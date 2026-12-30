"""Scenario runs on the new forecast models (pipeline.py of aprabot/forecast).

An organization uses them only when orgs/<org>/raw/forecast_model.json holds {"model": "pipeline"}.
Every other organization keeps the old forecast.py path in handler.py. Deleting that file switches
the organization back.

  days 1-28    client model (baseline.py): what will ship, given stock
  days 29-84   demand model (demand.py): what customers buy

Files per organization, all in its private folder:
  orgs/<org>/raw/With_Price.tsv      sales: ship_day, asin, postal_code, site_code, shipped_units,
                                     avg_our_price, avg_discount_amt (upper-case headers and SKU work too)
  orgs/<org>/raw/receipts.tsv        receipt_date, site_code, SKU, units_received, optional vendor_code
  orgs/<org>/raw/inventory.tsv       daily stock: date, site_code, SKU, inbound, inventory_start
  orgs/<org>/raw/weather.tsv         only for "Use weather signal": postal_code, ship_day, temp_mean, precip_mm
  orgs/<org>/scenarios/stock_input.csv
                                     the Inventory stock upload as --stock-file (written by scenarios-api);
                                     the run then also saves scenarios/<id>/stock_plan.json
  orgs/<org>/scenarios/models/       trained models, reused while the data and settings stay the same
  orgs/<org>/scenarios/backtest/<as-of>/{client,demand_a,demand_b}.tsv
                                     past weeks for the chart, written by the 'pipeline_backtest' job

The past weeks of the chart are a backtest trained up to 13 weeks before the last data day: the
client model for its first 4 weeks, the demand model for the 9 after. They are labelled as a
backtest, not as live accuracy.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

PIPELINE_DIR = os.environ.get('PIPELINE_DIR', '/var/task/pipeline')
FLAG_KEY = 'orgs/{org}/raw/forecast_model.json'
HORIZON_DAYS = 84
CLIENT_DAYS = 28
BACKTEST_WEEKS = 13
TIME_BUDGET = 850          # seconds for the whole invocation; Lambda stops at 900
SHARE_DAYS = 90            # days of sales used to split a site's forecast over postal codes
BACKTEST_WAIT = 3600       # seconds before a missing backtest is started again
MAX_RESULT_BYTES = 5_500_000   # latest.json goes through a 6 MB Lambda response
STOCK_INPUT_KEY = 'orgs/{org}/scenarios/stock_input.csv'


def model_settings(s3, bucket, org):
    """The organization's forecast_model.json, or {} when it has none."""
    from botocore.exceptions import ClientError
    try:
        body = s3.get_object(Bucket=bucket, Key=FLAG_KEY.format(org=org))['Body'].read()
    except ClientError as exc:
        # A missing key reads as AccessDenied without s3:ListBucket.
        if exc.response.get('Error', {}).get('Code') in ('NoSuchKey', 'AccessDenied', '404'):
            return {}
        raise
    return json.loads(body or b'{}')


def uses_pipeline(s3, bucket, org):
    """True when this organization is switched to the new models."""
    return model_settings(s3, bucket, org).get('model') == 'pipeline'


# ---------------------------------------------------------------- files --

def _new_workdir():
    """An empty folder per run. A warm Lambda keeps /tmp, so older runs' folders are removed first."""
    for old in glob.glob('/tmp/pipe-*'):
        shutil.rmtree(old, ignore_errors=True)
    return tempfile.mkdtemp(prefix='pipe-', dir='/tmp')


def _download(s3, bucket, key, dest, label):
    from botocore.exceptions import ClientError
    try:
        s3.download_file(bucket, key, dest)
    except ClientError as exc:
        raise ValueError(f'The {label} file is missing for this organization. '
                         f'Upload {os.path.basename(key)} to its raw folder.') from exc


def _normalize_sales(path):
    """Lower-case headers and the item column named asin, as the website writes uploads."""
    import pandas as pd
    df = pd.read_csv(path, sep='\t', dtype=str)
    df.columns = df.columns.str.strip().str.lower()
    if 'asin' not in df and 'sku' in df:
        df = df.rename(columns={'sku': 'asin'})
    missing = {'ship_day', 'asin', 'postal_code', 'site_code', 'shipped_units'} - set(df.columns)
    if missing:
        raise ValueError(f'The sales file needs the columns {", ".join(sorted(missing))}.')
    df['ship_day'] = pd.to_datetime(df['ship_day'], errors='coerce')
    df = df.dropna(subset=['ship_day'])
    for col in ('asin', 'postal_code', 'site_code'):
        df[col] = df[col].str.strip()
    return df


def _last_sunday(days):
    """The last day of the last complete Monday-Sunday week."""
    import pandas as pd
    last = pd.Timestamp(days.max()).normalize()
    return last - pd.Timedelta(days=(last.weekday() + 1) % 7)


def _prepare_inputs(s3, bucket, org, work, need_inventory=True, weather=False):
    """Download the organization's files and cut them at the last complete week."""
    import pandas as pd
    paths = {'sales': os.path.join(work, 'sales.tsv'), 'receipts': os.path.join(work, 'receipts.tsv'),
             'inventory': os.path.join(work, 'inventory.tsv'), 'weather': os.path.join(work, 'weather.tsv')}
    _download(s3, bucket, f'orgs/{org}/raw/With_Price.tsv', paths['sales'], 'sales')
    _download(s3, bucket, f'orgs/{org}/raw/receipts.tsv', paths['receipts'], 'deliveries (receipts)')
    if need_inventory:
        _download(s3, bucket, f'orgs/{org}/raw/inventory.tsv', paths['inventory'], 'daily stock (inventory)')
    if weather:
        _download(s3, bucket, f'orgs/{org}/raw/weather.tsv', paths['weather'], 'weather')

    sales = _normalize_sales(paths['sales'])
    as_of = _last_sunday(sales['ship_day'])
    dropped = int((sales['ship_day'] > as_of).sum())
    if dropped:
        print(f'[pipeline] dropping {dropped} sales row(s) after {as_of.date()}, the last complete week')
    sales = sales[sales['ship_day'] <= as_of]
    sales.to_csv(paths['sales'], sep='\t', index=False, date_format='%Y-%m-%d')

    receipts = pd.read_csv(paths['receipts'], sep='\t', dtype=str)
    day = pd.to_datetime(receipts['receipt_date'], errors='coerce')
    receipts[day <= as_of].to_csv(paths['receipts'], sep='\t', index=False)
    return paths, as_of


def _stock_input(h, org, work):
    """The organization's stock upload as the pipeline reads it, or None when there is none."""
    dest = os.path.join(work, 'stock.csv')
    try:
        h.s3.download_file(h.BUCKET, STOCK_INPUT_KEY.format(org=org), dest)
    except Exception:
        return None
    return dest if os.path.getsize(dest) else None


def stock_plan_for_site(path, anon):
    """stock_plan.json with the website's SKU names. SKUs without one (never sold, so not in
    the forecast) are left out, so an organization shown as SKU-001 never sees its own codes."""
    with open(path, encoding='utf-8') as fh:
        plan = json.load(fh)
    items = []
    for item in plan.get('items', []):
        name = anon.get(str(item.get('sku')))
        if name is not None:
            items.append({**item, 'sku': name})
    plan['skus_left_out'] = len({str(i.get('sku')) for i in plan.get('items', [])} - set(anon))
    plan['items'] = items
    return plan


def _sync_models_down(s3, bucket, prefix, folder):
    os.makedirs(folder, exist_ok=True)
    have = set()
    for page in s3.get_paginator('list_objects_v2').paginate(Bucket=bucket, Prefix=prefix):
        for obj in page.get('Contents', []):
            rel = obj['Key'][len(prefix):]
            if not rel or rel.endswith('/'):
                continue
            dest = os.path.join(folder, rel)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            s3.download_file(bucket, obj['Key'], dest)
            have.add(rel)
    print(f'[pipeline] {len(have)} saved model file(s) downloaded')
    return have


def _sync_models_up(s3, bucket, prefix, folder, had):
    new = 0
    for path in glob.glob(os.path.join(folder, '**', '*'), recursive=True):
        rel = os.path.relpath(path, folder).replace(os.sep, '/')
        if os.path.isfile(path) and rel not in had:
            s3.upload_file(path, bucket, prefix + rel)
            new += 1
    print(f'[pipeline] {new} new model file(s) saved')


def _run(args, cwd, started, label):
    """Run one forecast command within the time left; print its own logs when it fails."""
    left = TIME_BUDGET - (time.time() - started)
    if left < 60:
        raise RuntimeError(f'No time left to run the {label}.')
    env = os.environ.copy()
    env['PYTHONPATH'] = os.pathsep.join(p for p in ('/var/task', env.get('PYTHONPATH')) if p)
    print(f'[pipeline] running the {label}: {" ".join(os.path.basename(a) if os.sep in a else a for a in args[2:])}')
    try:
        proc = subprocess.run(args, cwd=cwd, env=env, timeout=left)
    except subprocess.TimeoutExpired:
        _print_logs(cwd)
        raise RuntimeError(f'The {label} did not finish within the time limit.')
    if proc.returncode != 0:
        _print_logs(cwd)
        raise RuntimeError(f'The {label} stopped with an error (exit {proc.returncode}). '
                           f'Its log is printed above in this log stream.')


def _print_logs(folder):
    for log in sorted(glob.glob(os.path.join(folder, '**', '*.log'), recursive=True)):
        with open(log, errors='replace') as fh:
            text = fh.read()
        print(f'----- {os.path.relpath(log, folder)} (last 4000 characters) -----\n{text[-4000:]}')


def _one(pattern, label):
    found = glob.glob(pattern, recursive=True)
    if len(found) != 1:
        raise RuntimeError(f'Expected one {label}, found {len(found)}.')
    return found[0]


# ------------------------------------------------------------- backtest --

DEMAND_PARTS = {'demand_a': (CLIENT_DAYS + 1, 60), 'demand_b': (61, 7 * BACKTEST_WEEKS)}
BACKTEST_PARTS = ('client',) + tuple(DEMAND_PARTS)


def _backtest_prefix(org, as_of):
    return f'orgs/{org}/scenarios/backtest/{as_of.date()}/'


def run_backtest(event, context, h):
    """Job 'pipeline_backtest': one model's backtest for the past weeks of the chart.

    part 'client' trains baseline.py up to 13 weeks before the last data day and forecasts its first
    28 days; parts 'demand_a' and 'demand_b' do the same with demand.py for days 29-60 and 61-91
    (one model per day, too many for one invocation). All run with --discount and without
    weather, as one history that every scenario shares.
    """
    import pandas as pd
    started = time.time()
    org, part = event['org_id'], event['part']
    work = _new_workdir()
    try:
        paths, as_of = _prepare_inputs(h.s3, h.BUCKET, org, work, need_inventory=part == 'client')
        train_end = as_of - pd.Timedelta(days=7 * BACKTEST_WEEKS)
        te = str(train_end.date())
        out = os.path.join(work, 'out')
        py = [sys.executable, '-u']
        if part == 'client':
            # Sales after the 28 days are left out, so the backtest forecasts only those days.
            sales = pd.read_csv(paths['sales'], sep='\t', dtype=str)
            keep = pd.to_datetime(sales['ship_day']) <= train_end + pd.Timedelta(days=CLIENT_DAYS)
            sales[keep].to_csv(paths['sales'], sep='\t', index=False)
            _run(py + [os.path.join(PIPELINE_DIR, 'baseline.py'), 'backtest', '--train-end', te, '--discount',
                       '--sales', paths['sales'], '--receipts-file', paths['receipts'],
                       '--inventory-file', paths['inventory'], '--sku-site-file', os.path.join(work, 'sku_site_day.tsv'),
                       '--outdir', out], work, started, 'client model backtest')
            first, last = 1, CLIENT_DAYS
        else:
            first, last = DEMAND_PARTS[part]
            _run(py + [os.path.join(PIPELINE_DIR, 'demand.py'), 'backtest', '--train-end', te,
                       '--first-day', str(first), '--horizon', str(last), '--discount', '--sales', paths['sales'],
                       '--sku-site-file', os.path.join(work, 'sku_site_day.tsv'), '--outdir', out],
                 work, started, 'demand model backtest')
        bt = pd.read_csv(_one(os.path.join(out, '**', 'backtest.tsv'), 'backtest.tsv'), sep='\t',
                         dtype={'SKU': str, 'postal_code': str}, parse_dates=['ship_day'])
        ahead = (bt['ship_day'] - train_end).dt.days
        bt = bt[(ahead >= first) & (ahead <= last)]
        dest = os.path.join(work, f'{part}.tsv')
        bt.to_csv(dest, sep='\t', index=False, date_format='%Y-%m-%d')
        h.s3.upload_file(dest, h.BUCKET, _backtest_prefix(org, as_of) + f'{part}.tsv')
        print(f'[pipeline] {part} backtest saved: {len(bt)} rows, days {first}-{last} after {te}')
        return {'status': 'saved', 'part': part}
    finally:
        shutil.rmtree(work, ignore_errors=True)


def _weather_ready_key(h, org, as_of, part):
    """Marker of models trained with this weather file, or None when the organization has none."""
    try:
        tag = h.s3.head_object(Bucket=h.BUCKET, Key=f'orgs/{org}/raw/weather.tsv')['ETag'].strip('"')
    except Exception:
        return None
    return f'orgs/{org}/scenarios/model_ready/{as_of.date()}_weather_{tag}_{part}.json'


def _weather_models_ready(h, org, as_of, function_name):
    """True once both weather models of this data are trained; otherwise start the training jobs.

    Weather adds model features, so the models trained without it cannot be reused, and training both
    in the scenario run itself passes Lambda's 15 minutes.
    """
    keys = [_weather_ready_key(h, org, as_of, part) for part in ('client', 'demand')]
    if None in keys or all(h._read_json(k) for k in keys):
        return True
    started = f'orgs/{org}/scenarios/model_ready/{as_of.date()}_weather_started.json'
    if time.time() - (h._read_json(started, default={}) or {}).get('at', 0) > BACKTEST_WAIT:
        h._write_json(started, {'at': time.time()})
        for part in ('client', 'demand'):
            h.lam.invoke(FunctionName=function_name, InvocationType='Event',
                         Payload=json.dumps({'job': 'pipeline_train', 'org_id': org, 'part': part,
                                             'weather': True}).encode())
        print('[pipeline] weather model training started')
    return False


def run_train(event, context, h):
    """Job 'pipeline_train': train one model on the latest data and save it for scenarios to reuse.

    Training both models in one scenario run can pass Lambda's 15 minutes (12 minutes on a laptop),
    so each model trains in its own invocation, with the same options as a scenario, with or without
    weather ('weather': true in the event).
    """
    started = time.time()
    org, part = event['org_id'], event['part']
    weather = bool(event.get('weather'))
    work = _new_workdir()
    try:
        paths, as_of = _prepare_inputs(h.s3, h.BUCKET, org, work, need_inventory=part == 'client', weather=weather)
        models = os.path.join(work, 'models')
        prefix = f'orgs/{org}/scenarios/models/'
        had = _sync_models_down(h.s3, h.BUCKET, prefix, models)
        common = ['--as-of', str(as_of.date()), '--discount', '--model-dir', models, '--sales', paths['sales'],
                  '--sku-site-file', os.path.join(work, 'sku_site_day.tsv'), '--outdir', os.path.join(work, 'out')]
        if weather:
            common += ['--weather', paths['weather']]
        py = [sys.executable, '-u']
        if part == 'client':
            _run(py + [os.path.join(PIPELINE_DIR, 'baseline.py'), 'forecast', '--receipts-file', paths['receipts'],
                       '--inventory-file', paths['inventory']] + common, work, started, 'client model training')
        else:
            _run(py + [os.path.join(PIPELINE_DIR, 'demand.py'), 'forecast', '--first-day', str(CLIENT_DAYS + 1),
                       '--horizon', str(HORIZON_DAYS)] + common, work, started, 'demand model training')
        _sync_models_up(h.s3, h.BUCKET, prefix, models, had)
        ready = _weather_ready_key(h, org, as_of, part) if weather else None
        if ready:
            h._write_json(ready, {'at': time.time()})
        return {'status': 'trained', 'part': part, 'weather': weather}
    finally:
        shutil.rmtree(work, ignore_errors=True)


PREPARE_JOBS = [('pipeline_backtest', p) for p in ('client', 'demand_a', 'demand_b')] + [
    ('pipeline_train', 'client'), ('pipeline_train', 'demand')]


def start_prepare(h, org, function_name):
    """Start the jobs that prepare new data: three backtest parts and two trainings."""
    for job, part in PREPARE_JOBS:
        h.lam.invoke(FunctionName=function_name, InvocationType='Event',
                     Payload=json.dumps({'job': job, 'org_id': org, 'part': part}).encode())
    print('[pipeline] backtest and training jobs started')


def _load_backtest(h, org, as_of, work, context):
    """Both backtest parts for this data, or start the jobs that make them."""
    import pandas as pd
    from botocore.exceptions import ClientError
    prefix = _backtest_prefix(org, as_of)
    parts = []
    try:
        for part in BACKTEST_PARTS:
            dest = os.path.join(work, f'bt_{part}.tsv')
            h.s3.download_file(h.BUCKET, prefix + f'{part}.tsv', dest)
            parts.append(pd.read_csv(dest, sep='\t', dtype={'SKU': str, 'postal_code': str}, parse_dates=['ship_day']))
        return pd.concat(parts, ignore_index=True)
    except ClientError:
        pass
    marker = h._read_json(prefix + 'started.json', default={}) or {}
    if time.time() - marker.get('at', 0) > BACKTEST_WAIT:
        h._write_json(prefix + 'started.json', {'at': time.time()})
        start_prepare(h, org, context.function_name)
    raise ValueError('The new data is being prepared (history and trained models). Run this scenario again '
                     'in about 20 minutes.')


# ------------------------------------------------------------ converter --

def _postal_shares(sales, cutoff):
    """Share of each postal code in a SKU's units at a site, over the SHARE_DAYS days up to cutoff.

    Falls back to the site's own postal mix for SKU x site pairs without recent sales, then to
    the site's mix over all its history. Shares of one SKU x site add up to 1.
    """
    import pandas as pd
    s = sales[sales['ship_day'] <= cutoff].copy()
    s['units'] = pd.to_numeric(s['shipped_units'], errors='coerce').fillna(0)
    s = s[s['units'] > 0]
    recent = s[s['ship_day'] > cutoff - pd.Timedelta(days=SHARE_DAYS)]

    def mix(frame, keys):
        u = frame.groupby(keys + ['postal_code'])['units'].sum()
        return (u / u.groupby(level=list(range(len(keys)))).transform('sum')).rename('share').reset_index()

    return mix(recent, ['asin', 'site_code']), mix(recent, ['site_code']), mix(s, ['site_code'])


def _split_to_postal(fc, shares):
    """fc: asin, site_code, week, f  ->  asin, postal_code, week, f (same totals per asin x site x week)."""
    import pandas as pd
    pair, site_recent, site_all = shares
    out = fc.merge(pair, on=['asin', 'site_code'], how='inner')
    rest = fc.merge(pair[['asin', 'site_code']].drop_duplicates(), on=['asin', 'site_code'], how='left', indicator=True)
    rest = rest[rest['_merge'] == 'left_only'].drop(columns='_merge')
    by_site = rest.merge(site_recent, on='site_code', how='inner')
    left = rest[~rest['site_code'].isin(site_recent['site_code'])]
    by_all = left.merge(site_all, on='site_code', how='inner')
    unknown = left[~left['site_code'].isin(site_all['site_code'])]
    if len(unknown) and unknown['f'].sum() > 0:
        # A site with no sales at all: keep its units under the site code so totals still add up.
        print(f'[pipeline] {unknown["f"].sum():.0f} unit(s) at sites without postal history kept under the site code')
    unknown = unknown.assign(postal_code=unknown['site_code'], share=1.0)
    allp = pd.concat([out, by_site, by_all, unknown], ignore_index=True)
    allp['f'] = allp['f'] * allp['share']
    return allp.groupby(['asin', 'postal_code', 'week'], as_index=False)['f'].sum()


def _largest_remainder(values, target):
    import numpy as np
    floor = np.floor(values)
    short = int(round(target - floor.sum()))
    if short > 0:
        floor[np.argsort(-(values - floor), kind='stable')[:short]] += 1
    return floor


def _round_hierarchy(zip_week):
    """Whole units that still add up: each week's total, then SKUs within it, then postal codes within each SKU.

    Rounding every number by itself loses most units of slow sellers (a SKU with 0.3 units a week
    shows 0 every week). Here each week's total is rounded once, and its units are handed out by
    the largest fractions.
    """
    import numpy as np
    z = zip_week.copy()
    z['fi'] = 0.0
    sku_week = z.groupby(['week', 'asin'], as_index=False)['f'].sum()
    sku_week['fi'] = 0.0
    for _, idx in sku_week.groupby('week').groups.items():
        vals = sku_week.loc[idx, 'f'].to_numpy(dtype=float)
        sku_week.loc[idx, 'fi'] = _largest_remainder(vals, round(vals.sum()))
    target = sku_week.set_index(['week', 'asin'])['fi']
    for key, idx in z.groupby(['week', 'asin']).groups.items():
        vals = z.loc[idx, 'f'].to_numpy(dtype=float)
        z.loc[idx, 'fi'] = _largest_remainder(vals, target[key])
    z['f'] = z['fi'].astype(np.int64)
    return z.drop(columns='fi')


def _weekly(df, value):
    out = df.copy()
    out['week'] = out['ship_day'].dt.to_period('W-SUN').dt.start_time
    return out


def build_result(forecast, backtest, sales, as_of, levers=None, own_codes=False):
    """forecast.tsv and the backtest -> the dashboard's weekly result.json.

    forecast, backtest: SKU, postal_code (= site code), ship_day, forecast_units (+ actual_units).
    sales: the normalized sales file (asin, postal_code = customer postal code, site_code).
    Returns (result, volume_error, anon). Error figures are computed per SKU, as the old converter did.
    """
    import pandas as pd
    levers = levers or {}
    train_end = as_of - pd.Timedelta(days=7 * BACKTEST_WEEKS)
    hist_weeks = list(pd.date_range(train_end + pd.Timedelta(days=1), periods=BACKTEST_WEEKS, freq='7D'))
    fut_weeks = list(pd.date_range(as_of + pd.Timedelta(days=1), periods=HORIZON_DAYS // 7, freq='7D'))
    weeks = hist_weeks + fut_weeks
    widx = {w: i for i, w in enumerate(weeks)}
    n, nb = len(weeks), len(hist_weeks)

    def site_frame(df):
        d = df.rename(columns={'SKU': 'asin', 'postal_code': 'site_code'})
        d['asin'] = d['asin'].astype(str).str.strip()
        d['site_code'] = d['site_code'].astype(str).str.strip()
        d = _weekly(d, 'forecast_units')
        return d.groupby(['asin', 'site_code', 'week'], as_index=False)['forecast_units'].sum().rename(
            columns={'forecast_units': 'f'})

    fut = site_frame(forecast)
    fut = fut[fut['week'].isin(fut_weeks)]
    bt = site_frame(backtest)
    bt = bt[bt['week'].isin(hist_weeks)]

    fut_zip = _split_to_postal(fut, _postal_shares(sales, as_of))
    bt_zip = _split_to_postal(bt, _postal_shares(sales, train_end))

    capped_units = None
    if 'unit_cap' in levers:
        postal = levers.get('postal_code')
        sel = fut_zip['postal_code'].str.upper().eq(postal.upper()) if postal else fut_zip['f'].notna()
        if not sel.any():
            raise ValueError('No forecast rows match the postal code for the cap.')
        totals = fut_zip.loc[sel].groupby('week')['f'].transform('sum')
        ratios = (levers['unit_cap'] / totals.where(totals > 0)).clip(upper=1).fillna(1)
        capped_units = float((fut_zip.loc[sel, 'f'] * (1 - ratios)).sum())
        fut_zip.loc[sel, 'f'] *= ratios

    zip_f = _round_hierarchy(pd.concat([bt_zip, fut_zip], ignore_index=True))

    act = sales.copy()
    act['units'] = pd.to_numeric(act['shipped_units'], errors='coerce').fillna(0)
    act = _weekly(act, 'units')
    act = act[act['week'].isin(hist_weeks)]
    zip_a = act.groupby(['asin', 'postal_code', 'week'], as_index=False)['units'].sum().rename(columns={'units': 'a'})
    zip_a['a'] = zip_a['a'].round().astype('int64')

    rank = pd.concat([zip_a.groupby('asin')['a'].sum().rename('a'),
                      zip_f.groupby('asin')['f'].sum().rename('f')], axis=1).fillna(0)
    rank = rank.sort_values(['a', 'f'], ascending=False, kind='stable')
    # SKU-001 by volume, or the organization's own codes when it shows them.
    anon = {asin: (str(asin) if own_codes else f'SKU-{i + 1:03d}') for i, asin in enumerate(rank.index)}

    amounts = {}
    units = pd.to_numeric(sales['shipped_units'], errors='coerce')
    for field, col in (('avgPrice', 'avg_our_price'), ('avgDiscount', 'avg_discount_amt')):
        if col in sales:
            val = pd.to_numeric(sales[col], errors='coerce')
            ok = (units > 0) & (val >= 0)
            amounts[field] = ((val[ok] * units[ok]).groupby(sales.loc[ok, 'asin']).sum()
                              / units[ok].groupby(sales.loc[ok, 'asin']).sum()).to_dict()

    def series(frame, col, hist_fill, fut_fill):
        out = {}
        for (asin, *rest), g in frame.groupby(['asin'] + (['postal_code'] if 'postal_code' in frame else [])):
            key = (asin, rest[0]) if rest else asin
            arr = [hist_fill] * nb + [fut_fill] * (n - nb)
            for w, v in zip(g['week'], g[col]):
                arr[widx[w]] = int(v)
            out[key] = arr
        return out

    a_zip = series(zip_a, 'a', 0, None)
    f_zip = series(zip_f, 'f', 0, 0)
    a_sku = series(zip_a.groupby(['asin', 'week'], as_index=False)['a'].sum(), 'a', 0, None)
    f_sku = series(zip_f.groupby(['asin', 'week'], as_index=False)['f'].sum(), 'f', 0, 0)

    blank_a = [0] * nb + [None] * (n - nb)
    blank_f = [0] * n
    skus = {}
    zips_of = {}
    for asin, postal in set(a_zip) | set(f_zip):
        zips_of.setdefault(asin, set()).add(postal)
    all_a = [0] * nb + [None] * (n - nb)
    all_f = [0] * n
    abserr = [0] * nb
    for asin, sku in anon.items():
        a = a_sku.get(asin, list(blank_a))
        f = f_sku.get(asin, list(blank_f))
        by_zip = {}
        for p in sorted(zips_of.get(asin, ())):
            za, zf = a_zip.get((asin, p), list(blank_a)), f_zip.get((asin, p), list(blank_f))
            # Postal codes with no unit in any week are left out: a site's forecast is spread over
            # every postal code it serves, and listing all of them made the file 30 MB.
            if any(v for v in za if v) or any(zf):
                by_zip[p] = {'a': za, 'f': zf}
        entry = {'a': a, 'f': f, 'byZip': by_zip}
        for field, values in amounts.items():
            v = values.get(asin)
            if v is not None and 0 <= v < float('inf'):
                entry[field] = round(float(v), 2)
        skus[sku] = entry
        for i in range(n):
            all_f[i] += f[i]
            if i < nb:
                all_a[i] += a[i]
                abserr[i] += abs(a[i] - f[i])

    tot_a = sum(all_a[:nb])
    w = [round(100 * abserr[i] / all_a[i], 2) if all_a[i] else 0.0 for i in range(nb)] + [None] * (n - nb)
    overall = round(100 * sum(abserr) / tot_a, 2) if tot_a else 0.0
    volume_error = round(100 * (sum(all_f[:nb]) - tot_a) / tot_a, 2) if tot_a else 0.0
    result = {
        'weeks': [w_.strftime('%Y-%m-%d') for w_ in weeks],
        'overallWape': overall,
        'backtestWeeks': nb,
        'cappedUnits': round(capped_units) if capped_units is not None else None,
        'model': 'pipeline',
        'all': {'a': all_a, 'f': all_f, 'w': w},
        'skus': skus,
    }
    return result, volume_error, anon


# --------------------------------------------------------------- run ----

def _scenario_prices(h, org, config, sales_path, work):
    """The website's discount schemes and price lever as --future-prices, limited to the 84 days."""
    import pandas as pd
    out = os.path.join(work, 'scenario_prices.tsv')
    if not h._build_scenario_prices(org, config, sales_path, out, None, horizon=HORIZON_DAYS):
        return None
    # The new models take no negative or missing discount (a sale above the list
    # price, or no discount recorded); those days count as no discount.
    prices = pd.read_csv(out, sep='\t', dtype={'asin': str, 'postal_code': str})
    prices['avg_discount_amt'] = pd.to_numeric(prices['avg_discount_amt'], errors='coerce').fillna(0).clip(lower=0)
    prices.to_csv(out, sep='\t', index=False)
    return out


def run_scenario(event, context, h):
    """A scenario run for an organization on the new models. Same outputs as the old path."""
    import pandas as pd
    started = time.time()
    org_id, scenario_id = event['org_id'], event['scenario_id']
    levers = event.get('levers', {}) or {}
    weather = bool(event.get('weather', False))
    work = _new_workdir()
    try:
        ignored = [k for k in ('ad_spend', 'ad_spend_pct', 'holiday_off', 'excluded_holiday_dates') if levers.get(k)]
        if ignored:
            print(f'[pipeline] not supported by the new models, ignored: {", ".join(ignored)}')
        config = h._read_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json') or {}
        paths, as_of = _prepare_inputs(h.s3, h.BUCKET, org_id, work, weather=weather)
        backtest = _load_backtest(h, org_id, as_of, work, context)
        if weather and not _weather_models_ready(h, org_id, as_of, context.function_name):
            raise ValueError('The weather models for this data are being trained. Run this scenario again '
                             'in about 20 minutes.')

        models = os.path.join(work, 'models')
        model_prefix = f'orgs/{org_id}/scenarios/models/'
        had = _sync_models_down(h.s3, h.BUCKET, model_prefix, models)

        out = os.path.join(work, 'out')
        args = [sys.executable, '-u', os.path.join(PIPELINE_DIR, 'pipeline.py'),
                '--as-of', str(as_of.date()), '--horizon', str(HORIZON_DAYS),
                '--sales', paths['sales'], '--receipts-file', paths['receipts'],
                '--inventory-file', paths['inventory'], '--sku-site-file', os.path.join(work, 'sku_site_day.tsv'),
                '--outdir', out, '--model-dir', models, '--discount']
        if weather:
            args += ['--weather', paths['weather']]
        prices = _scenario_prices(h, org_id, config, paths['sales'], work)
        if prices:
            args += ['--future-prices', prices]
        stock = _stock_input(h, org_id, work)
        if stock:
            args += ['--stock-file', stock]
        try:
            _run(args, work, started, 'forecast')
        except RuntimeError:
            # The stock plan runs after forecast.tsv is written: keep the forecast without it.
            if not (stock and glob.glob(os.path.join(out, '*', 'forecast.tsv'))):
                raise
            print('[pipeline] the stock plan stopped with an error; the forecast is kept without it')
            stock = None
        _sync_models_up(h.s3, h.BUCKET, model_prefix, models, had)

        forecast = pd.read_csv(_one(os.path.join(out, '*', 'forecast.tsv'), 'forecast.tsv'), sep='\t',
                               dtype={'SKU': str, 'postal_code': str}, parse_dates=['ship_day'])
        sales = _normalize_sales(paths['sales'])
        own_codes = model_settings(h.s3, h.BUCKET, org_id).get('sku_codes') == 'own'
        result, volume_error, anon = build_result(forecast, backtest, sales, as_of, levers, own_codes)
        h._total_wape(result)

        previous, previous_skus = h._comparison_history(paths['sales'], result['weeks'], anon)
        result['all']['lastYear'] = previous
        for sku, history in previous_skus.items():
            result['skus'][sku]['lastYear'] = history
        result['id'] = scenario_id
        result['holidayCalendar'] = 'IN'
        result['campaignPlanningReady'] = True
        size = len(json.dumps(result, separators=(',', ':')))
        print(f'[pipeline] result.json is {size / 1e6:.2f} MB; forecast total {forecast["forecast_units"].sum():.0f} units')
        if size > MAX_RESULT_BYTES:
            raise ValueError(f'The result is {size / 1e6:.1f} MB, above the 6 MB the dashboard can load.')

        h._write_json(f'orgs/{org_id}/scenarios/{scenario_id}/anon.json', anon)
        h._write_json(f'orgs/{org_id}/scenarios/{scenario_id}/result.json', result)
        plan_files = glob.glob(os.path.join(out, '*', 'stock_plan.json')) if stock else []
        if len(plan_files) == 1:
            plan = stock_plan_for_site(plan_files[0], anon)
            body = json.dumps(plan, separators=(',', ':')).encode('utf-8')
            h.s3.put_object(Bucket=h.BUCKET, Key=f'orgs/{org_id}/scenarios/{scenario_id}/stock_plan.json',
                            Body=body, ContentType='application/json')
            print(f'[pipeline] stock_plan.json: {len(plan["items"])} SKU x site pairs, {len(body) / 1e6:.1f} MB, '
                  f'{plan["skus_left_out"]} SKU(s) without a forecast left out')
        inventory_json = h.compute_monthly_inventory(paths['sales'], anon)
        if inventory_json is not None:
            h._write_json(f'orgs/{org_id}/scenarios/{scenario_id}/inventory.json', inventory_json)

        config = h._read_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', default={})
        config.update({'status': 'completed', 'completed_at': h._now(), 'wape': result['overallWape'],
                       'volume_error': volume_error, 'model': 'pipeline'})
        h._write_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', config)
        h._update_index(org_id, scenario_id, {'status': 'completed', 'wape': result['overallWape'],
                                              'volume_error': volume_error, 'completed_at': config['completed_at']})
        print(f'[pipeline] scenario completed in {time.time() - started:.0f}s')
    except Exception as exc:
        import traceback
        print(f'SCENARIO_RUN_ERROR[{scenario_id}]: {exc}\n{traceback.format_exc()[-1500:]}')
        try:
            config = h._read_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', default={})
            config.update({'status': 'failed', 'error': str(exc)[:500], 'failed_at': h._now()})
            h._write_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', config)
            h._update_index(org_id, scenario_id, {'status': 'failed', 'error': str(exc)[:500]})
        except Exception as inner:
            print(f'SCENARIO_RUN_ERROR[{scenario_id}]: also failed to record status: {inner}')
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return {'ok': True}
