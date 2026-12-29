import json
import os
import subprocess
import sys
import traceback
from datetime import datetime, timezone

import boto3

import calendars
import pipeline_runner
from boto3.dynamodb.conditions import Key

s3  = boto3.client('s3')
lam = boto3.client('lambda')
amplify_table = boto3.resource('dynamodb').Table(os.environ.get('AMPLIFY_TABLE_NAME', 'aprabot-amplify'))
BUCKET = os.environ.get('BUCKET_NAME', 'aprabot-forecast-751835847089')
EXPLAIN_RUNNER_FUNCTION = os.environ.get('EXPLAIN_RUNNER_FUNCTION', 'aprabot-explain-runner')

RAW_INPUT   = '/tmp/With_Price.tsv'
RAW_WEATHER = '/tmp/weather.tsv'
RAW_FUTURE_PRICES = '/tmp/future_prices.tsv'
RAW_AD_SPEND = '/tmp/ad_spend.tsv'
RAW_SCENARIO_PRICES = '/tmp/scenario_prices.tsv'
CUSTOM_RAW  = '/tmp/custom_upload'
OUTDIR      = '/tmp/out'
FORECAST_PY = '/var/task/forecast.py'
TRAIN_END   = '2024-12-31'
FUTURE_HORIZON_DAYS = 364  # 52 weeks beyond the last real data point
BACKTEST_FRACTION = 0.2   # for custom uploads: last 20% of unique dates held out


def _now():
    return datetime.now(timezone.utc).isoformat()


def _read_local_json(path, default=None):
    try:
        with open(path) as fh:
            return json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def _read_json(key, default=None):
    try:
        obj = s3.get_object(Bucket=BUCKET, Key=key)
        return json.loads(obj['Body'].read().decode('utf-8'))
    except s3.exceptions.NoSuchKey:
        return default
    except s3.exceptions.ClientError as exc:
        # S3 returns 403 (not 404) for GetObject on a missing key when the
        # caller lacks ListBucket — treat that the same as "not found".
        if exc.response.get('Error', {}).get('Code') in ('AccessDenied', '403'):
            return default
        raise


def _write_json(key, data):
    s3.put_object(Bucket=BUCKET, Key=key, Body=json.dumps(data).encode('utf-8'),
                   ContentType='application/json')


def _update_index(org_id, scenario_id, patch):
    idx = _read_json(f'orgs/{org_id}/scenarios/index.json', default={'scenarios': []})
    found = False
    for s in idx['scenarios']:
        if s['id'] == scenario_id:
            s.update(patch)
            found = True
            break
    if not found:
        entry = {'id': scenario_id}
        entry.update(patch)
        idx['scenarios'].append(entry)
    _write_json(f'orgs/{org_id}/scenarios/index.json', idx)


REQUIRED_INPUT_COLS = {
    'ship_day': {'ship_day'},
    'sku': {'asin'},
    'postal_code': {'postal_code'},
    'shipped_units': {'shipped_units', 'shipment_units'},
}


INLINE_EXPLAIN_MAX_SERIES = 60  # see _count_series()'s call site for why


def _input_country(path):
    import pandas as pd
    codes = pd.read_csv(path, sep='\t', dtype=str, usecols=lambda c: c.strip().lower() == 'postal_code')
    return calendars.country_of(codes.iloc[:, 0].dropna().unique()) if codes.shape[1] else None


def _count_series(path):
    """Distinct ASIN x postal_code series in a finalized RAW_INPUT tsv —
    used to decide whether --explain is safe to run inline (see that call
    site's own comment). Cheap: only reads the two key columns, not the
    whole file."""
    import pandas as pd
    df = pd.read_csv(path, sep='\t', dtype=str, usecols=lambda c: c.strip().lower() in ('asin', 'postal_code'))
    df.columns = [c.strip().lower() for c in df.columns]
    return df[['asin', 'postal_code']].drop_duplicates().shape[0]


def _validate_custom_input(path):
    import pandas as pd
    df = pd.read_csv(path, sep='\t', nrows=5)
    cols_lower = {c.strip().lower() for c in df.columns}
    missing = [label for label, opts in REQUIRED_INPUT_COLS.items() if not (opts & cols_lower)]
    if missing:
        raise ValueError(
            f"Uploaded file is missing required column(s): {', '.join(missing)}. "
            f"Expected at least: ship_day, sku, postal_code, shipped_units "
            f"(see the input template).")


def _normalize_upload_columns(df):
    """Translate uploaded SKU headers to the bundled model's product key."""
    df.columns = [str(column).strip().lower() for column in df.columns]
    aliases = ('sku', 'sku_id', 'asin')
    product = next((column for column in aliases if column in df.columns), None)
    if product is None:
        return df
    alternate = [column for column in aliases if column != product and column in df.columns]
    df = df.drop(columns=alternate).rename(columns={product: 'asin'})
    df['asin'] = df['asin'].astype('string').str.strip()
    return df


def _merge_exogenous_sheet(ship_df, other_df, key_candidates, required_keys, label):
    """Left-join an optional exogenous sheet (Price) onto the Shipments sheet
    using whichever of key_candidates are present in both. Skips (with a log
    line, not an error) if the required subset of keys isn't there — an
    unrecognized sheet shouldn't take down the whole run."""
    other_df = _normalize_upload_columns(other_df).dropna(how='all')
    if other_df.empty:
        return ship_df
    merge_keys = [c for c in key_candidates if c in ship_df.columns and c in other_df.columns]
    if not required_keys.issubset(set(merge_keys)):
        print(f"[custom_input] {label} sheet present but missing expected join columns "
              f"(needs at least {sorted(required_keys)}, found {list(other_df.columns)}) — skipping.")
        return ship_df
    return ship_df.merge(other_df, on=merge_keys, how='left', suffixes=('', f'_{label.lower()}'))


FUTURE_PRICE_REQUIRED_COLS = {'ship_day', 'asin', 'postal_code'}


def _download_custom_input(key):
    """Download a user-uploaded input file and normalize it to the
    tab-separated format forecast.py expects, validating required columns.

    For .xlsx, reads separate Shipments / Price / Weather / Future Price
    sheets — all but Shipments are optional; an empty or missing sheet just
    means that signal falls back to the platform default (no price
    features, the default weather.tsv, or flat carry-forward for the
    forward forecast). .csv/.tsv uploads are treated as a single Shipments
    sheet with no separate exogenous data (that split is an xlsx-only
    feature).

    Returns (has_custom_weather, has_custom_future_prices) — whether
    RAW_WEATHER / RAW_FUTURE_PRICES were written, so the caller knows
    whether to fall back to platform defaults / omit the --future-prices
    flag.
    """
    import pandas as pd

    ext = os.path.splitext(key)[1].lower()
    local_raw = CUSTOM_RAW + ext
    s3.download_file(BUCKET, key, local_raw)

    has_custom_weather = False
    has_custom_future_prices = False

    if ext == '.xlsx':
        sheets = pd.read_excel(local_raw, sheet_name=None, dtype=str)
        by_name = {str(k).strip().lower(): v for k, v in sheets.items()}

        ship_df = by_name.get('shipments')
        if ship_df is None:  # backward-compatible: no explicit "Shipments" tab
            ship_df = next(iter(sheets.values()))
        ship_df = _normalize_upload_columns(ship_df).dropna(how='all')

        price_df = by_name.get('price')
        if price_df is not None:
            ship_df = _merge_exogenous_sheet(
                ship_df, price_df, ['ship_day', 'asin', 'postal_code'],
                {'ship_day', 'asin'}, 'Price')

        weather_df = by_name.get('weather')
        if weather_df is not None:
            weather_df = _normalize_upload_columns(weather_df).dropna(how='all')
            if not weather_df.empty:
                weather_df.to_csv(RAW_WEATHER, sep='\t', index=False)
                has_custom_weather = True

        # Future Price is NOT merged onto Shipments — unlike historical
        # Price, these rows describe dates beyond the last real shipment,
        # so there's nothing in Shipments for them to join to. Written as
        # its own file and fed to forecast.py's --future-prices instead.
        future_price_df = by_name.get('future price')
        if future_price_df is not None:
            future_price_df = _normalize_upload_columns(future_price_df).dropna(how='all')
            cols_lower = {c.strip().lower() for c in future_price_df.columns}
            has_price_col = bool({'avg_our_price', 'avg_discount_amt'} & cols_lower)
            if future_price_df.empty:
                pass
            elif not FUTURE_PRICE_REQUIRED_COLS.issubset(cols_lower) or not has_price_col:
                print(f"[custom_input] Future Price sheet present but missing expected columns "
                      f"(needs {sorted(FUTURE_PRICE_REQUIRED_COLS)} plus avg_our_price and/or "
                      f"avg_discount_amt, found {list(future_price_df.columns)}) — skipping.")
            else:
                future_price_df.to_csv(RAW_FUTURE_PRICES, sep='\t', index=False)
                has_custom_future_prices = True

        ship_df.to_csv(RAW_INPUT, sep='\t', index=False)
    else:
        delimiter = ',' if ext == '.csv' else '\t'
        df = pd.read_csv(local_raw, sep=delimiter, dtype=str)
        _normalize_upload_columns(df).to_csv(RAW_INPUT, sep='\t', index=False)

    _validate_custom_input(RAW_INPUT)
    return has_custom_weather, has_custom_future_prices


def _dynamic_train_end(path, backtest_fraction=BACKTEST_FRACTION):
    """Pick a train/backtest split for an arbitrary uploaded date range: the
    last `backtest_fraction` of unique ship_day values become the backtest
    window (and, with --forecast-future, the model also extrapolates beyond
    the very last date in the file)."""
    import pandas as pd
    dates = pd.read_csv(path, sep='\t', usecols=lambda c: c.strip().lower() == 'ship_day')
    col = dates.columns[0]
    uniq = sorted(pd.to_datetime(dates[col], errors='coerce').dropna().dt.normalize().unique())
    if len(uniq) < 20:
        raise ValueError(
            f"Uploaded file only has {len(uniq)} distinct date(s) — need at least "
            f"20 days of history to train and backtest a model.")
    cutoff_idx = max(1, min(int(len(uniq) * (1 - backtest_fraction)), len(uniq) - 2))
    return pd.Timestamp(uniq[cutoff_idx]).strftime('%Y-%m-%d')


def _trim_partial_trailing_week(path):
    """Drop any trailing partial week from the input before forecasting.

    Weeks are bucketed Mon-Sun (W-SUN). If the raw data's last date isn't a
    Sunday, that final week is undercounted — e.g. data ending on a
    Wednesday gives that week only 3 of 7 days of volume. Left in, it both
    corrupts the last backtest week's reported accuracy AND, more
    importantly, seeds the recursive forecast's very first lag/rolling
    features with an artificially depressed "current level", which then
    propagates through the entire forward horizon.
    """
    import pandas as pd
    df = pd.read_csv(path, sep='\t', dtype=str)
    date_col = next((c for c in df.columns if c.strip().lower() == 'ship_day'), None)
    if not date_col:
        return
    dates = pd.to_datetime(df[date_col], errors='coerce')
    max_date = dates.max()
    if pd.isna(max_date):
        return
    days_since_sunday = (max_date.weekday() + 1) % 7  # Mon=0..Sun=6 -> 0 if already Sunday
    if days_since_sunday == 0:
        return
    cutoff = max_date - pd.Timedelta(days=days_since_sunday)
    keep = dates <= cutoff
    dropped = int((~keep).sum())
    if dropped:
        print(f"[trim] dropping {dropped} row(s) from the incomplete trailing week "
              f"(data ran through {max_date.date()}, trimmed to the last complete "
              f"week ending {cutoff.date()})")
        df[keep].to_csv(path, sep='\t', index=False)


def _seasonal_index(raw_path):
    """Per-ASIN week-of-year seasonal factor, averaged across ALL real
    history in raw_path (typically 2-3 years) — more robust than the
    1-year backtest alone. Each ASIN's factors average to ~1.0 across its
    own weeks, so multiplying a flat forecast by these restores the
    historical seasonal shape without changing the overall level.

    Returns (per_asin_index, catalog_wide_index) — the second is a
    fallback for ASIN/week-of-year combinations with too little signal.
    """
    import pandas as pd

    df = pd.read_csv(raw_path, sep='\t', parse_dates=['ship_day'], dtype={'asin': str, 'ASIN': str})
    asin_col = 'asin' if 'asin' in df.columns else 'ASIN'
    unit_col = 'shipped_units' if 'shipped_units' in df.columns else 'shipment_units'
    df = df.rename(columns={asin_col: 'ASIN', unit_col: 'units'})
    df['week'] = df['ship_day'].dt.to_period('W-SUN').dt.start_time
    df['woy'] = df['week'].dt.isocalendar().week.astype(int)

    wk = df.groupby(['ASIN', 'week', 'woy'], as_index=False)['units'].sum()
    asin_mean = wk.groupby('ASIN')['units'].transform('mean')
    wk = wk[asin_mean > 0].copy()
    wk['rel'] = wk['units'] / asin_mean[asin_mean > 0]

    per_asin = wk.groupby(['ASIN', 'woy'])['rel'].mean().to_dict()
    catalog_wide = wk.groupby('woy')['rel'].mean().to_dict()
    return per_asin, catalog_wide


def _apply_seasonal_correction(future_wk_asin, per_asin_idx, catalog_idx, ramp_weeks=8):
    """Blend the model's raw forward forecast toward a historical seasonal
    shape as the horizon grows. The recursive model's own week-to-week
    shape is trustworthy near-term (where this pipeline is validated) but
    dampens badly beyond ~8 weeks out — the first `ramp_weeks` stay close
    to the model's own numbers, then the seasonal index takes over,
    rescaled to match the model's own average level so the correction
    changes shape, not the model's implied overall volume.
    """
    import pandas as pd

    future_wk_asin = future_wk_asin.sort_values(['ASIN', 'week']).copy()
    future_wk_asin['woy'] = future_wk_asin['week'].dt.isocalendar().week.astype(int)
    future_wk_asin['fwd_rank'] = future_wk_asin.groupby('ASIN').cumcount()

    def factor(row):
        f = per_asin_idx.get((row['ASIN'], row['woy']))
        if f is None or f <= 0:
            f = catalog_idx.get(row['woy'], 1.0)
        return f if f and f > 0 else 1.0

    future_wk_asin['seasonal_f'] = future_wk_asin.apply(factor, axis=1)
    model_avg = future_wk_asin.groupby('ASIN')['f'].transform('mean')
    seasonal_target = model_avg * future_wk_asin['seasonal_f']
    blend = (future_wk_asin['fwd_rank'] / ramp_weeks).clip(0, 1)
    future_wk_asin['f'] = future_wk_asin['f'] * (1 - blend) + seasonal_target * blend
    return future_wk_asin.drop(columns=['woy', 'fwd_rank', 'seasonal_f'])


def _confidence_weight(bt_vol_by_asin):
    """Trust weight per ASIN by backtest-volume rank — same tiering as the
    dashboard's High/Medium/Lower confidence badge, expressed as how much
    to trust that ASIN's own long-horizon model average (vs. anchoring it
    to a trusted trend applied to its real trailing level)."""
    ranked = bt_vol_by_asin.sort_values(ascending=False)
    n = len(ranked) or 1
    weight = {}
    for i, asin in enumerate(ranked.index):
        pct = i / n
        weight[asin] = 0.85 if pct < 0.15 else 0.5 if pct < 0.5 else 0.15
    return weight


def _apply_level_correction(future_wk_asin, wk_asin, trail_win):
    """On top of the shape correction, also correct the overall LEVEL for
    lower-volume SKUs. The shape fix only reshapes week-to-week variation
    around whatever average the model landed on — for lower-volume SKUs
    that average is itself still depressed by the same long-horizon
    compounding. Blend each SKU's forward average toward (its own real
    trailing level x a trusted trend factor computed only from
    High-confidence SKUs), weighted by how much we trust that SKU's own
    model average.
    """
    bt_vol = wk_asin.groupby('ASIN')['a'].sum()
    trust = _confidence_weight(bt_vol)

    all_weeks_sorted = sorted(wk_asin['week'].unique())
    trail_weeks = set(all_weeks_sorted[-trail_win:]) if trail_win else set(all_weeks_sorted)
    trailing_actual = wk_asin[wk_asin['week'].isin(trail_weeks)].groupby('ASIN')['a'].mean()

    model_avg = future_wk_asin.groupby('ASIN')['f'].mean()

    high_conf = [a for a, w in trust.items() if w >= 0.85]
    hc_model_sum = model_avg[model_avg.index.isin(high_conf)].sum()
    hc_trailing_sum = trailing_actual[trailing_actual.index.isin(high_conf)].sum()
    trend_factor = (hc_model_sum / hc_trailing_sum) if hc_trailing_sum else 1.0

    out = future_wk_asin.copy()
    for asin, idx in out.groupby('ASIN').groups.items():
        m_avg = model_avg.get(asin)
        t_avg = trailing_actual.get(asin)
        if not m_avg or m_avg <= 0 or t_avg is None or t_avg <= 0:
            continue
        corrected_avg = t_avg * trend_factor
        w = trust.get(asin, 0.5)
        final_avg = m_avg * w + corrected_avg * (1 - w)
        out.loc[idx, 'f'] = out.loc[idx, 'f'] * (final_avg / m_avg)
    return out


def transform_to_weekly(tsv_path, future_tsv_path=None, raw_history_path=None, levers=None):
    """Aggregate the daily SKU x ZIP backtest to weekly per-SKU totals, with
    ASINs replaced by rank-ordered SKU-### ids and postal codes dropped —
    matches the anonymization policy used for forecast/latest.json.

    If future_tsv_path (from --forecast-future) is given, its weeks are
    appended after the backtest weeks with actual=None (genuinely unknown)
    and forecast=the forward prediction. overallWape/volume_error are
    computed from the backtest weeks only — the forward forecast never
    affects the accuracy metrics, only extends the chart data.

    Returns (result_dict, volume_error, anon) — anon is the ASIN->SKU-###
    mapping, also needed by build_explain_by_sku() to translate
    forecast_explain.json's ASIN keys.
    """
    import pandas as pd

    df = pd.read_csv(tsv_path, sep='\t', parse_dates=['ship_day'], dtype={'ASIN': str, 'postal_code': str})
    df['week'] = df['ship_day'].dt.to_period('W-SUN').dt.start_time

    wk_asin = (df.groupby(['ASIN', 'week'], as_index=False)
                 .agg(a=('actual_units', 'sum'), f=('forecast_units', 'sum')))
    wk_asin_zip = (df.groupby(['ASIN', 'postal_code', 'week'], as_index=False)
                     .agg(a=('actual_units', 'sum'), f=('forecast_units', 'sum')))

    weeks = sorted(wk_asin['week'].unique())
    weeks_set = set(weeks)

    asin_totals = wk_asin.groupby('ASIN')['a'].sum().sort_values(ascending=False)
    asin_ids = list(asin_totals.index)
    anon = {asin: f"SKU-{i+1:03d}" for i, asin in enumerate(asin_ids)}

    # Volume-weighted average selling price per ASIN, over its full raw
    # history (not just the backtest window) — a stable "typical price" per
    # SKU rather than one skewed by a single promo-heavy week. avg_our_price
    # is already the transaction price (see the Knowledge Base's own
    # Pricing Terminology: "the list/selling price feature"), not something
    # avg_discount_amt needs subtracted from — so revenue = units x this
    # price is a real (if approximate — no exact per-order figure exists in
    # this dataset) estimate, not a made-up number. Read from
    # raw_history_path specifically because tsv_path (the backtest output)
    # only ever has actual_units/forecast_units — price never survives
    # forecast.py's own pipeline that far, only the raw input has it.
    historical_amounts = {}
    if raw_history_path and os.path.exists(raw_history_path):
        fields = {'avgPrice': 'avg_our_price', 'avgDiscount': 'avg_discount_amt'}
        columns = {'asin', 'shipped_units', *fields.values()}
        try:
            history = pd.read_csv(raw_history_path, sep='\t',
                                  usecols=lambda name: name in columns, dtype={'asin': str})
            if {'asin', 'shipped_units'}.issubset(history.columns):
                units = pd.to_numeric(history['shipped_units'], errors='coerce')
                for field, column in fields.items():
                    if column not in history:
                        continue
                    amounts = pd.to_numeric(history[column], errors='coerce')
                    valid = (units > 0) & (units < float('inf')) & (amounts >= 0) & (amounts < float('inf'))
                    weighted = (amounts[valid] * units[valid]).groupby(history.loc[valid, 'asin']).sum()
                    totals = units[valid].groupby(history.loc[valid, 'asin']).sum()
                    historical_amounts[field] = (weighted / totals).to_dict()
        except Exception as exc:
            print(f"HISTORICAL_PRICE_CALC_FAILED: {exc}")

    capped_units = None
    future_wk_asin = None
    future_wk_asin_zip = None
    future_weeks = []
    if future_tsv_path and os.path.exists(future_tsv_path):
        fdf = pd.read_csv(future_tsv_path, sep='\t', parse_dates=['ship_day'], dtype={'ASIN': str, 'postal_code': str})
        fdf['week'] = fdf['ship_day'].dt.to_period('W-SUN').dt.start_time
        future_wk_asin = (fdf.groupby(['ASIN', 'week'], as_index=False)
                              .agg(f=('forecast_units', 'sum')))
        future_wk_asin_zip = (fdf.groupby(['ASIN', 'postal_code', 'week'], as_index=False)
                                  .agg(f=('forecast_units', 'sum')))
        # Drop any week already covered by the backtest — the last backtest
        # week and first future week can land in the same W-SUN bucket at
        # the data boundary. Keep the backtest's (real, complete) week.
        future_weeks = sorted(w for w in future_wk_asin['week'].unique() if w not in weeks_set)
        future_wk_asin = future_wk_asin[future_wk_asin['week'].isin(future_weeks)]
        future_wk_asin_zip = future_wk_asin_zip[future_wk_asin_zip['week'].isin(future_weeks)]

        # The recursive forecast dampens seasonal amplitude badly beyond
        # its validated ~8-week horizon (short-term lag/rolling features
        # become fully self-referential). Correct the shape using a
        # seasonal index from real multi-year history, blended in over the
        # first ramp_weeks so the model's own near-term signal still leads.
        if raw_history_path and os.path.exists(raw_history_path) and not future_wk_asin.empty:
            future_wk_asin_raw = future_wk_asin[['ASIN', 'week', 'f']].rename(columns={'f': 'f_raw'})
            per_asin_idx, catalog_idx = _seasonal_index(raw_history_path)
            future_wk_asin = _apply_seasonal_correction(future_wk_asin, per_asin_idx, catalog_idx)
            future_wk_asin = _apply_level_correction(
                future_wk_asin, wk_asin, trail_win=min(len(future_weeks), len(weeks)))

            # Propagate the same SKU-week correction ratio down to the ZIP
            # breakdown, so sum(byZip forward forecasts) == the corrected
            # SKU-level forward forecast shown in the aggregate chart.
            ratio = future_wk_asin[['ASIN', 'week', 'f']].merge(future_wk_asin_raw, on=['ASIN', 'week'])
            ratio['ratio'] = ratio.apply(
                lambda r: (r['f'] / r['f_raw']) if r['f_raw'] else 1.0, axis=1)
            future_wk_asin_zip = future_wk_asin_zip.merge(
                ratio[['ASIN', 'week', 'ratio']], on=['ASIN', 'week'], how='left')
            future_wk_asin_zip['ratio'] = future_wk_asin_zip['ratio'].fillna(1.0)
            future_wk_asin_zip['f'] = future_wk_asin_zip['f'] * future_wk_asin_zip['ratio']
            future_wk_asin_zip = future_wk_asin_zip.drop(columns=['ratio'])

    if levers and 'unit_cap' in levers and future_wk_asin_zip is not None:
        postal = levers.get('postal_code')
        frame = future_wk_asin_zip
        selected = frame['postal_code'].astype(str).str.upper().eq(postal.upper()) if postal else frame['f'].notna()
        if not selected.any():
            raise ValueError('No forecast rows match the postal code for the cap.')
        totals = frame.loc[selected].groupby('week')['f'].transform('sum')
        ratios = (levers['unit_cap'] / totals.where(totals > 0)).clip(upper=1).fillna(1)
        capped_units = float((frame.loc[selected, 'f'] * (1 - ratios)).sum())
        frame.loc[selected, 'f'] *= ratios
        future_wk_asin = frame.groupby(['ASIN', 'week'], as_index=False)['f'].sum()

    all_weeks = weeks + future_weeks
    week_strs = [w.strftime('%Y-%m-%d') for w in all_weeks]
    widx = {w: i for i, w in enumerate(all_weeks)}
    n = len(all_weeks)
    backtest_week_count = len(weeks)

    skus = {}
    for asin in asin_ids:
        sub = wk_asin[wk_asin['ASIN'] == asin].set_index('week')
        a = [None] * n
        f = [None] * n
        for w, row in sub.iterrows():
            i = widx[w]
            a[i] = round(float(row['a']))
            f[i] = round(float(row['f']))
        if future_wk_asin is not None:
            fsub = future_wk_asin[future_wk_asin['ASIN'] == asin].set_index('week')
            for w, row in fsub.iterrows():
                i = widx[w]
                f[i] = round(float(row['f']))  # a stays None — genuinely unknown

        by_zip = {}
        zip_codes = sorted(wk_asin_zip.loc[wk_asin_zip['ASIN'] == asin, 'postal_code'].unique())
        for zip_code in zip_codes:
            za = [None] * n
            zf = [None] * n
            zsub = wk_asin_zip[(wk_asin_zip['ASIN'] == asin) & (wk_asin_zip['postal_code'] == zip_code)].set_index('week')
            for w, row in zsub.iterrows():
                i = widx[w]
                za[i] = round(float(row['a']))
                zf[i] = round(float(row['f']))
            if future_wk_asin_zip is not None:
                zfsub = future_wk_asin_zip[(future_wk_asin_zip['ASIN'] == asin) & (future_wk_asin_zip['postal_code'] == zip_code)].set_index('week')
                for w, row in zfsub.iterrows():
                    i = widx[w]
                    zf[i] = round(float(row['f']))
            by_zip[str(zip_code)] = {'a': za, 'f': zf}

        sku_entry = {'a': a, 'f': f, 'byZip': by_zip}
        for field, values in historical_amounts.items():
            value = values.get(asin)
            if value is not None and 0 <= value < float('inf'):
                sku_entry[field] = round(float(value), 2)
        skus[anon[asin]] = sku_entry

    all_a = [None] * n
    all_f = [None] * n
    all_abserr = [0.0] * backtest_week_count
    backtest_a_by_week = [0.0] * backtest_week_count
    for _, row in wk_asin.iterrows():
        i = widx[row['week']]
        all_a[i] = (all_a[i] or 0) + row['a']
        all_f[i] = (all_f[i] or 0) + row['f']
        all_abserr[i] += abs(row['a'] - row['f'])
        backtest_a_by_week[i] += row['a']
    if future_wk_asin is not None:
        for _, row in future_wk_asin.iterrows():
            i = widx[row['week']]
            all_f[i] = (all_f[i] or 0) + row['f']

    all_w = [round(100 * all_abserr[i] / backtest_a_by_week[i], 2) if backtest_a_by_week[i] else 0.0
             for i in range(backtest_week_count)] + [None] * len(future_weeks)
    overall_wape = round(100 * sum(all_abserr) / sum(backtest_a_by_week), 2) if sum(backtest_a_by_week) else 0.0
    tot_a = sum(backtest_a_by_week)
    tot_f_backtest = sum(all_f[i] for i in range(backtest_week_count))
    volume_error = round(100 * (tot_f_backtest - tot_a) / tot_a, 2) if tot_a else 0.0

    return {
        'weeks': week_strs,
        'overallWape': overall_wape,
        'backtestWeeks': backtest_week_count,
        'cappedUnits': round(capped_units) if capped_units is not None else None,
        'all': {
            'a': [round(x) if x is not None else None for x in all_a],
            'f': [round(x) if x is not None else None for x in all_f],
            'w': all_w,
        },
        'skus': skus,
    }, volume_error, anon


# ── Monthly inventory (Cycle Stock + Safety Stock) ─────────────────────────
# Implements the methodology from Monthly_Inventory_Methodology.docx
# (supplied 2026-09-26): for every SKU x pincode x calendar month, using the
# real daily shipment history —
#   Cycle Stock  = ĀDD × Order Cycle Length / 2      (Order Cycle Length := LT)
#   Safety Stock = Z × √( LT·σd² + ĀDD²·σLT² )
# ĀDD/σd (average/std-dev of daily demand) are computed fresh per month from
# the data; LT (lead time), σLT (lead-time std-dev), and Z (service-level
# factor) are NOT in this dataset — the source doc is explicit that these
# are placeholder ASSUMPTIONS pending real vendor PO/GRN lead-time records
# (its own Section 6), not measured figures. Keep presenting them as such
# wherever this output is shown — never let a placeholder read as a fact.
INVENTORY_LT_DAYS      = 14.0   # assumed average lead time (days)
INVENTORY_LT_CV        = 0.75   # assumed lead-time coefficient of variation
INVENTORY_SERVICE_LEVEL = 0.95  # target fill rate
INVENTORY_Z            = 1.65   # Z for 95% service level (1.28@90%, 2.05@98%)


def compute_monthly_inventory(raw_history_path, anon):
    """Per (SKU, pincode, calendar month): avg/std daily demand, Cycle
    Stock, Safety Stock, and their sum, from the real daily raw history
    (NOT the weekly backtest/forecast — this needs true day-level
    granularity, and the full multi-year history, not just the ~1-year
    backtest window).

    Missing calendar days are treated as zero demand (densified before
    computing daily std-dev) — matches the source doc's own instruction
    that a day with no recorded sale is a real zero, not a missing value,
    or day-to-day variability would be understated.

    Returns None (never raises) if raw_history_path is missing/unreadable
    or has no usable rows — this is a best-effort enhancement on top of the
    main scenario result, never something that should fail the run.
    """
    import numpy as np
    import pandas as pd

    if not raw_history_path or not os.path.exists(raw_history_path):
        print(f"INVENTORY_CALC_SKIPPED: raw_history_path={raw_history_path!r} missing or falsy")
        return None
    try:
        # Read legacy default datasets and normalized custom uploads identically.
        wanted = {'ship_day', 'asin', 'postal_code', 'shipped_units', 'shipment_units'}
        df = pd.read_csv(raw_history_path, sep='\t',
                          dtype=str, usecols=lambda c: c.strip().lower() in wanted)
        df.columns = [c.strip().lower() for c in df.columns]
        if 'shipped_units' not in df.columns and 'shipment_units' in df.columns:
            df = df.rename(columns={'shipment_units': 'shipped_units'})
        if not {'ship_day', 'asin', 'postal_code', 'shipped_units'}.issubset(df.columns):
            print(f"INVENTORY_CALC_SKIPPED: required columns not found after alias handling, "
                  f"got columns={list(df.columns)}")
            return None

        df['ship_day'] = pd.to_datetime(df['ship_day'], errors='coerce')
        df = df.dropna(subset=['ship_day'])
        df['shipped_units'] = pd.to_numeric(df['shipped_units'], errors='coerce').fillna(0.0)
        if df.empty:
            print("INVENTORY_CALC_SKIPPED: no rows left after parsing ship_day/shipped_units")
            return None
        print(f"INVENTORY_CALC: {len(df):,} rows, {df['asin'].nunique()} asins, "
              f"{df['postal_code'].nunique()} postal codes, anon has {len(anon)} entries")

        full_range = pd.date_range(df['ship_day'].min(), df['ship_day'].max(), freq='D')
        grid = (df.groupby(['asin', 'postal_code', 'ship_day'])['shipped_units'].sum()
                  .unstack(['asin', 'postal_code'], fill_value=0.0)
                  .reindex(full_range, fill_value=0.0))

        monthly_mean = grid.resample('MS').mean()
        monthly_std  = grid.resample('MS').std(ddof=0)  # population std within that month
        months = [d.strftime('%Y-%m') for d in monthly_mean.index]

        sigma_lt = INVENTORY_LT_CV * INVENTORY_LT_DAYS
        cycle  = monthly_mean * INVENTORY_LT_DAYS / 2.0
        safety = INVENTORY_Z * np.sqrt(
            INVENTORY_LT_DAYS * (monthly_std ** 2) + (monthly_mean ** 2) * (sigma_lt ** 2))
        total  = cycle + safety

        by_sku = {}
        for asin in sorted({a for a, _ in grid.columns}):
            sku_id = anon.get(asin)
            if sku_id is None:
                continue  # present in raw history but not in this run's own anon map — skip
            by_zip = {}
            for a, z in grid.columns:
                if a != asin:
                    continue
                by_zip[str(z)] = {
                    'add':         [round(float(x), 1) for x in monthly_mean[(a, z)].values],
                    'sigmaD':      [round(float(x), 1) for x in monthly_std[(a, z)].values],
                    'cycleStock':  [round(float(x)) for x in cycle[(a, z)].values],
                    'safetyStock': [round(float(x)) for x in safety[(a, z)].values],
                    'total':       [round(float(x)) for x in total[(a, z)].values],
                }
            by_sku[sku_id] = {'byZip': by_zip}
        print(f"INVENTORY_CALC: built {len(by_sku)} sku(s) of {len({a for a, _ in grid.columns})} "
              f"raw asin(s) — {len(months)} months")

        return {
            'months': months,
            'params': {
                'leadTimeDays': INVENTORY_LT_DAYS,
                'leadTimeCv': INVENTORY_LT_CV,
                'serviceLevel': INVENTORY_SERVICE_LEVEL,
                'z': INVENTORY_Z,
                'assumptionsNote': (
                    'Lead time and lead-time variability are not in the source data — '
                    'assumed placeholders pending real vendor PO/GRN lead-time records, '
                    'per the methodology doc\'s own Section 6.'),
            },
            'bySku': by_sku,
        }
    except Exception as exc:
        print(f"INVENTORY_CALC_FAILED: {exc} — this scenario will have no inventory data")
        return None


def build_explain_by_sku(explain_path, anon):
    """Aggregate forecast.py's --explain output (per postal code, per day,
    per feature pct_effect — see recursive_forecast's docstring for why it's
    a multiplicative % and not a raw unit) into per-SKU, per-day top-5
    features expressed as real unit deltas.

    Summing pct_effect directly across postal codes would be wrong — each
    ZIP's percentage is relative to that ZIP's own base prediction, so
    percentages from different ZIPs aren't additive. Converting each ZIP's
    percentage back to that ZIP's own unit delta first (using the `units`
    forecast.py persisted alongside it) makes the aggregation additive and
    correct. Returns {sku: {ship_day: [{feature, units, pct_of_forecast},
    ...top 5 by |units|]}} — empty dict if forecast.py wasn't run with
    --explain or produced no forward horizon.
    """
    if not os.path.exists(explain_path):
        return {}
    with open(explain_path) as fh:
        raw = json.load(fh)

    out = {}
    for asin, days in raw.items():
        sku = anon.get(asin)
        if not sku:
            continue
        sku_out = out.setdefault(sku, {})
        for day_str, rows in days.items():
            day_total = sum(r['units'] for r in rows)
            feature_totals = {}
            for r in rows:
                units = r['units']
                for f in r['features']:
                    delta = units - units / (1 + f['pct_effect'] / 100)
                    feature_totals[f['feature']] = feature_totals.get(f['feature'], 0.0) + delta
            ranked = sorted(feature_totals.items(), key=lambda kv: abs(kv[1]), reverse=True)[:5]
            sku_out[day_str] = [
                {
                    'feature': name,
                    'units': round(delta, 2),
                    'pct_of_forecast': round(100 * delta / day_total, 1) if day_total else None,
                }
                for name, delta in ranked
            ]
    return out


# Committed campaign plans supply scheduled spend for the forecast input.
def _committed_campaign_plans(org_id):
    query = {'KeyConditionExpression': Key('pk').eq(f'ORG#{org_id}') & Key('sk').begins_with('PLAN#'),
             'ConsistentRead': True}
    while True:
        page = amplify_table.query(**query)
        yield from (plan for plan in page.get('Items', []) if plan.get('status') == 'committed')
        if not page.get('LastEvaluatedKey'):
            break
        query['ExclusiveStartKey'] = page['LastEvaluatedKey']


def _shipment_scope_history(raw_path, asins):
    """Return targeted sales mix and the latest actual shipment date."""
    import pandas as pd

    df = pd.read_csv(raw_path, sep='\t', dtype=str,
                      usecols=lambda c: c.strip().lower() in ('asin', 'postal_code', 'ship_day', 'shipped_units', 'shipment_units'))
    df.columns = [c.strip().lower() for c in df.columns]
    if 'shipped_units' not in df.columns and 'shipment_units' in df.columns:
        df = df.rename(columns={'shipment_units': 'shipped_units'})
    df['asin'] = df['asin'].str.strip()
    df['postal_code'] = df['postal_code'].str.strip()
    df['shipped_units'] = pd.to_numeric(df['shipped_units'], errors='coerce').fillna(0).clip(lower=0)
    last_actual = pd.to_datetime(df['ship_day'], errors='coerce').dt.normalize().max()
    df = df[df['asin'].isin(asins)]
    totals = df.groupby(['asin', 'postal_code'])['shipped_units'].sum()

    shares = {}
    for asin in asins:
        if asin not in totals.index.get_level_values(0):
            continue
        sub = totals.loc[asin]
        if sub.sum() > 0:
            shares[asin] = (sub / sub.sum()).to_dict()
    return shares, last_actual


def _build_ad_spend_tsv(org_id, raw_path, out_path, levers=None):
    import pandas as pd

    levers = levers or {}
    mappings = {}
    scoped = []
    for plan in _committed_campaign_plans(org_id):
        forecast_id = plan['forecast_id']
        if forecast_id not in mappings:
            anon = _read_json(f'orgs/{org_id}/scenarios/{forecast_id}/anon.json') or {}
            mappings[forecast_id] = {sku: asin for asin, sku in anon.items()}
        for line in plan['scope']:
            asin = mappings[forecast_id].get(line['sku'])
            if asin:
                scoped.append((plan, {**line, 'asin': asin}))
            else:
                print(f"AD_SPEND_SKIP: plan {plan['code']} is missing its approved SKU mapping")
    if not scoped:
        return False
    volume, last_actual = _shipment_scope_history(raw_path, {line['asin'] for _, line in scoped})
    if pd.isna(last_actual):
        return False
    first_forecast_day = last_actual + pd.Timedelta(days=1)
    last_forecast_day = last_actual + pd.Timedelta(days=FUTURE_HORIZON_DAYS)
    rows = {}
    for plan, line in scoped:
        historical = volume.get(line['asin'], {})
        target_postal_codes = set(line['postal_codes'])
        weights = {postal: weight for postal, weight in historical.items()
                   if postal.upper() in target_postal_codes}
        total = sum(weights.values())
        if not total:
            print(f"AD_SPEND_SKIP: plan {plan['code']} scope has no matching shipment volume")
            continue
        amount = float(plan['daily_budget_yen']) * int(line['share']) / 100
        start = max(first_forecast_day, pd.Timestamp(line['start_date']))
        end = min(last_forecast_day, pd.Timestamp(line['end_date']))
        for day in pd.date_range(start, end, freq='D'):
            for postal, weight in weights.items():
                if weight:
                    key = (line['asin'], postal, day.strftime('%Y-%m-%d'))
                    multiplier = 1
                    campaign = levers.get('campaign_code')
                    location = levers.get('postal_code')
                    if (not campaign or campaign == plan['code']) and (not location or location.upper() == postal.upper()):
                        multiplier += levers.get('spend_pct', 0) / 100
                    rows[key] = rows.get(key, 0) + amount * weight * multiplier / total
    if not rows:
        return False
    pd.DataFrame([(*key, spend) for key, spend in rows.items()],
                 columns=['asin', 'postal_code', 'ship_day', 'ad_spend_yen']).to_csv(out_path, sep='\t', index=False)
    return True


def _total_wape(result):
    """Headline WAPE with all SKUs added up per week, so one SKU's miss can offset another's.

    overallWape and all.w become that figure; skuWape keeps the error per SKU and week (used to
    flag SKUs far worse than the rest). A result that already has skuWape is left as it is.
    """
    if not isinstance(result, dict) or 'skuWape' in result or not isinstance(result.get('all'), dict):
        return result
    a, f = result['all'].get('a') or [], result['all'].get('f') or []
    nb = result.get('backtestWeeks')
    nb = len(a) if nb is None else nb
    num = den = 0.0
    w = []
    for i, actual in enumerate(a):
        if i < nb and actual is not None:
            err = abs(actual - (f[i] if i < len(f) and f[i] is not None else 0))
            num, den = num + err, den + actual
            w.append(round(100 * err / actual, 2) if actual else 0.0)
        else:
            w.append(None)
    result['skuWape'] = result.get('overallWape')
    result['overallWape'] = round(100 * num / den, 2) if den else 0.0
    result['all']['w'] = w
    return result


def _comparison_history(raw_path, weeks, anon):
    import pandas as pd

    source = pd.read_csv(raw_path, sep='\t', dtype=str)
    source.columns = source.columns.str.strip().str.lower()
    units = 'shipped_units' if 'shipped_units' in source else 'shipment_units'
    source['date'] = pd.to_datetime(source['ship_day'], errors='coerce')
    source['units'] = pd.to_numeric(source[units], errors='coerce')
    source['asin'] = source['asin'].str.strip()
    source = source.dropna(subset=['date', 'units'])
    source['week'] = source['date'].dt.to_period('W-SUN').dt.start_time
    covered = source.groupby('week')['units'].sum()
    by_product = source.groupby(['asin', 'week'])['units'].sum()
    start = source['date'].min().normalize()
    end = source['date'].max().normalize()
    priors = [pd.Timestamp(week) - pd.Timedelta(days=364) for week in weeks]
    present = [week >= start and week + pd.Timedelta(days=6) <= end and week in covered for week in priors]
    totals = [round(float(covered[week])) if known else None for week, known in zip(priors, present)]
    # A week with sales data where the SKU sold nothing is 0, not unknown.
    skus = {sku: [round(float(by_product.get((str(asin), week), 0))) if known else None
                  for week, known in zip(priors, present)] for asin, sku in anon.items()}
    return totals, skus


def _record_detected_schemes(org, raw_path):
    import pandas as pd

    sales = pd.read_csv(raw_path, sep='\t', dtype=str)
    sales.columns = sales.columns.str.strip().str.lower()
    code_column = next((name for name in ('scheme_id', 'scheme') if name in sales), None)
    if not code_column:
        return
    sales['code'] = sales[code_column].str.strip().str.upper()
    sales['day'] = pd.to_datetime(sales['ship_day'], errors='coerce')
    units = 'shipped_units' if 'shipped_units' in sales else 'shipment_units'
    sales['units'] = pd.to_numeric(sales[units], errors='coerce')
    detected = {}
    for code, rows in sales.dropna(subset=['code', 'day']).groupby('code'):
        if not code or len(code) > 80 or any(ord(ch) < 32 for ch in code):
            continue
        detected[code] = {'first_seen': rows['day'].min().date().isoformat(),
                          'last_seen': rows['day'].max().date().isoformat(),
                          'observed_units': float(rows['units'].sum(min_count=1)) if rows['units'].notna().any() else None}
    if not detected:
        return
    key = f'orgs/{org}/scenarios/detected-schemes.json'
    for attempt in range(3):
        try:
            existing = s3.get_object(Bucket=BUCKET, Key=key)
            registry = json.loads(existing['Body'].read())
            condition = {'IfMatch': existing['ETag']}
        except s3.exceptions.ClientError as exc:
            if exc.response['Error']['Code'] not in ('NoSuchKey', '404', '403', 'AccessDenied'):
                raise
            registry, condition = {}, {'IfNoneMatch': '*'}
        try:
            s3.put_object(Bucket=BUCKET, Key=key, Body=json.dumps({**registry, **detected}).encode(),
                          ContentType='application/json', **condition)
            return
        except s3.exceptions.ClientError as exc:
            if exc.response['Error']['Code'] not in ('PreconditionFailed', 'ConditionalRequestConflict', '409', '412') or attempt == 2:
                raise


def _approved_sku_product(org, sku):
    """Resolve a SKU-### from the approved forecast (what the planner sees)
    back to its product id via that forecast's own anon.json."""
    latest = _read_json(f'orgs/{org}/forecast/latest.json') or {}
    anon = _read_json(f'orgs/{org}/scenarios/{latest.get("id")}/anon.json') if latest.get('id') else None
    product = next((str(p) for p, s in (anon or {}).items() if s == sku), None)
    if not product:
        raise ValueError(f'{sku} is not in the approved forecast.')
    return product


def _build_scenario_prices(org, config, raw_path, output, workbook_prices=None, horizon=None):
    import pandas as pd

    levers = config.get('levers', {})
    plans = config.get('discount_schemes', [])
    price_pct = levers.get('price_pct')
    if not plans and price_pct is None:
        return False
    raw = pd.read_csv(raw_path, sep='\t', dtype=str)
    raw.columns = raw.columns.str.strip().str.lower()
    if 'avg_our_price' not in raw:
        if price_pct is not None:
            raise ValueError('Price overrides require selling prices in shipment history.')
        return False
    raw['ship_day'] = pd.to_datetime(raw['ship_day'], errors='coerce')
    first = raw['ship_day'].dt.normalize().max() + pd.Timedelta(days=1)
    last = first + pd.Timedelta(days=(horizon or FUTURE_HORIZON_DAYS) - 1)
    cols = ['asin', 'postal_code', 'ship_day', 'avg_our_price', 'avg_discount_amt']
    for column in cols[3:]:
        if column not in raw:
            raw[column] = 0
        raw[column] = pd.to_numeric(raw[column], errors='coerce')
    raw[['asin', 'postal_code']] = raw[['asin', 'postal_code']].apply(lambda col: col.str.strip())
    price = raw.dropna(subset=['ship_day', 'avg_our_price']).loc[lambda row: row['avg_our_price'] > 0].sort_values('ship_day').drop_duplicates(
        ['asin', 'postal_code'], keep='last').set_index(['asin', 'postal_code'])
    postal_lookup = {(product, postal.upper()): postal for product, postal in price.index
                     if isinstance(postal, str)}
    changes = {}
    mappings = {}
    for plan in plans:
        revision = plan['forecast_id']
        if revision not in mappings:
            anon = _read_json(f'orgs/{org}/scenarios/{revision}/anon.json') or {}
            mappings[revision] = {sku: str(product) for product, sku in anon.items()}
        for line in plan['scope']:
            product = mappings[revision].get(line['sku'])
            postal = postal_lookup.get((product, line['postal_code'].upper()))
            key = (product, postal)
            if postal is None:
                continue
            prev = price.loc[key]
            list_price = prev['avg_our_price'] + (0 if pd.isna(prev['avg_discount_amt']) else prev['avg_discount_amt'])
            discount = line['discount'] if plan['mechanic'] == 'Flat amount off' else list_price * line['discount'] / 100
            if discount >= list_price:
                raise ValueError(f'Scheme {plan["code"]} exceeds the known list price for its scope.')
            for day in pd.date_range(max(first, pd.Timestamp(line['start_date'])),
                                     min(last, pd.Timestamp(line['end_date']))):
                target = (*key, day)
                if target not in changes or changes[target][1] < discount:
                    changes[target] = (list_price - discount, discount)

    update = pd.DataFrame([(*key, *values) for key, values in changes.items()], columns=cols)
    if workbook_prices:
        workbook = pd.read_csv(workbook_prices, sep='\t', dtype={'asin':str, 'postal_code':str})
        workbook.columns = workbook.columns.str.strip().str.lower()
        workbook['ship_day'] = pd.to_datetime(workbook['ship_day'], errors='coerce')
        update = pd.concat([workbook, update], ignore_index=True).drop_duplicates(cols[:3], keep='last')
    if price_pct is not None:
        sku = levers.get('price_sku')
        postal = levers.get('price_postal_code')
        if 'price_sku' not in levers and 'price_postal_code' not in levers:
            # Older runs stored one target or used the shared postal code.
            scope, target = levers.get('price_scope'), levers.get('price_target')
            if scope == 'sku':
                sku = target
            else:
                postal = target if scope == 'zip' else levers.get('postal_code')
        product = _approved_sku_product(org, sku) if sku else None
        relevant = [key for key in price.index
                    if (not product or key[0] == product)
                    and (not postal or (isinstance(key[1], str) and key[1].upper() == postal.upper()))]
        if not relevant:
            raise ValueError('No matching selling price was found for the scenario scope.')
        keys = pd.DataFrame(relevant, columns=cols[:2])
        keys = keys.merge(pd.DataFrame({'ship_day': pd.date_range(first, last)}), how='cross')
        keys = keys.merge(price.reset_index()[cols[:2] + cols[3:]], on=cols[:2])
        if not update.empty:
            keys = keys.merge(update[cols], on=cols[:3], how='left', suffixes=('', '_planned'))
            for column in cols[3:]:
                keys[column] = keys[column + '_planned'].fillna(keys[column])
        keys['avg_our_price'] *= 1 + price_pct / 100
        update = keys[cols] if update.empty else pd.concat([update, keys[cols]], ignore_index=True)
        update = update.drop_duplicates(cols[:3], keep='last')
    if update.empty:
        return False
    update.to_csv(output, sep='\t', index=False)
    return True


def handler(event, context):
    if event.get('job') == 'pipeline_backtest':
        return pipeline_runner.run_backtest(event, context, sys.modules[__name__])
    if event.get('job') == 'pipeline_train':
        return pipeline_runner.run_train(event, context, sys.modules[__name__])
    if event.get('job') == 'pipeline_prepare':
        # After new data is uploaded: history and trained models, ready before the first scenario.
        pipeline_runner.start_prepare(sys.modules[__name__], event['org_id'], context.function_name)
        return {'status': 'started'}
    if event.get('job') == 'scan_schemes':
        org = event['org_id']
        _download_custom_input(event['custom_input_key'])
        _record_detected_schemes(org, RAW_INPUT)
        return {'status': 'scanned'}

    org_id      = event['org_id']
    scenario_id = event['scenario_id']
    label       = event.get('label', 'Untitled scenario')
    known_prices = bool(event.get('known_prices', True))
    calibrate    = bool(event.get('calibrate', True))
    weather      = bool(event.get('weather', True))
    refresh_days = int(event.get('refresh_days', 28))
    custom_input_key = event.get('custom_input_key')
    levers = event.get('levers', {})

    # Organizations switched to the new models (orgs/<org>/raw/forecast_model.json) run them
    # instead; uploads of custom data keep the old model.
    if not custom_input_key and pipeline_runner.uses_pipeline(s3, BUCKET, org_id):
        return pipeline_runner.run_scenario(event, context, sys.modules[__name__])

    try:
        os.makedirs(OUTDIR, exist_ok=True)
        has_custom_weather = False
        has_custom_future_prices = False
        if custom_input_key:
            has_custom_weather, has_custom_future_prices = _download_custom_input(custom_input_key)
            _trim_partial_trailing_week(RAW_INPUT)
            train_end = _dynamic_train_end(RAW_INPUT)
        else:
            # This org's own default/base dataset — NOT a shared platform
            # file. Each org uploads its own raw/With_Price.tsv once (see
            # README's data-template step); running a forecast against
            # another org's data here would be a real cross-tenant leak.
            s3.download_file(BUCKET, f'orgs/{org_id}/raw/With_Price.tsv', RAW_INPUT)
            _trim_partial_trailing_week(RAW_INPUT)
            train_end = TRAIN_END
        config = _read_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json') or {}
        if custom_input_key:
            try:
                _record_detected_schemes(org_id, RAW_INPUT)
            except Exception as exc:
                print(f'Scheme detection could not be saved for {scenario_id}: {exc}')
        if weather and not has_custom_weather:
            s3.download_file(BUCKET, 'raw/weather.tsv', RAW_WEATHER)

        # --explain stays inline (in this same forecast.py call) only when the
        # input is actually small enough for that to be safe. This USED to be
        # a blanket "custom upload == always small" assumption — wrong
        # whenever someone's custom upload IS full-catalog scale (confirmed
        # 2026-09-08: a 217-series custom upload hit this exact path, ran the
        # backtest fine, then the Lambda hit its hard 900s ceiling mid-explain
        # and was killed with no chance to write a 'failed' status — the
        # scenario was left stuck at 'running' forever). The actual
        # discriminator is series count, not where the data came from: the
        # platform default full-catalog run (217 series x 364 forward days)
        # was already confirmed too slow for inline --explain on 2026-09-03
        # (backtest ~240s + ~2.5s/explain-day extrapolates past 900s on its
        # own) — INLINE_EXPLAIN_MAX_SERIES sits comfortably under that so any
        # upload of comparable scale takes the same safe path, custom or not.
        # Either way, explain isn't lost — just deferred to the same async
        # aprabot-explain-runner invoke the full-catalog case already uses,
        # further down.
        inline_explain = _count_series(RAW_INPUT) <= INLINE_EXPLAIN_MAX_SERIES

        # forecast.py knows only Japan's holidays; other countries' data gets
        # its own calendar (None = leave forecast.py's as it is).
        country = _input_country(RAW_INPUT)
        calendar = calendars.holidays(country)
        adjust_holidays = levers.get('holiday_off') or levers.get('excluded_holiday_dates')
        forecast_entry = (os.path.join(os.path.dirname(FORECAST_PY), 'forecast_entry.py')
                          if adjust_holidays or calendar is not None else FORECAST_PY)
        print(f'HOLIDAY_CALENDAR: {country or "unclear, using JP"}')
        args = [sys.executable, '-u', forecast_entry,
                '--input', RAW_INPUT,
                '--outdir', OUTDIR,
                '--train-end', train_end,
                '--refresh-days', str(refresh_days),
                '--forecast-future',
                '--horizon', str(FUTURE_HORIZON_DAYS)]
        if inline_explain:
            args.append('--explain')
        if known_prices:
            args.append('--known-prices')
        if calibrate:
            args.append('--calibrate')
        if weather:
            args += ['--weather', RAW_WEATHER]
        workbook_prices = RAW_FUTURE_PRICES if has_custom_future_prices else None
        if _build_scenario_prices(org_id, config, RAW_INPUT, RAW_SCENARIO_PRICES, workbook_prices if known_prices else None):
            args += ['--future-prices', RAW_SCENARIO_PRICES]
        elif known_prices and workbook_prices:
            args += ['--future-prices', workbook_prices]

        # Resolve committed plans against their original approved forecast.
        has_ad_spend = _build_ad_spend_tsv(org_id, RAW_INPUT, RAW_AD_SPEND, levers)
        if has_ad_spend:
            args += ['--ad-spend', RAW_AD_SPEND]

        # Lambda's own hard ceiling is 900s; leave ~40s for transform_to_weekly +
        # the S3 writes that follow, which are fast (seconds) but real.
        #
        # Deliberately NOT capture_output=True: piping to a buffer means nothing
        # reaches CloudWatch until the process ends, so a timeout leaves zero
        # progress visibility (hit this blind 2026-09-03 diagnosing a real
        # timeout — genuinely couldn't tell whether forecast.py was stuck at
        # startup or nearly done). Inheriting stdout/stderr streams forecast.py's
        # own prints straight into this Lambda's live log output instead.
        env = os.environ.copy()
        if calendar is not None:
            env['APRA_HOLIDAY_CALENDAR'] = ','.join(day for day, _ in calendar)
        if adjust_holidays:
            import pandas as pd
            dates = pd.read_csv(RAW_INPUT, sep='\t', usecols=lambda c: c.strip().lower() == 'ship_day')
            env['APRA_HOLIDAY_LAST_ACTUAL'] = str(pd.to_datetime(dates.iloc[:, 0], errors='coerce').max().date())
            env['APRA_HOLIDAY_POSTAL'] = levers.get('holiday_postal_code', '')
            env['APRA_HOLIDAY_ALL_OFF'] = '1' if levers.get('holiday_off') else '0'
            env['APRA_HOLIDAY_EXCLUDED_DATES'] = ','.join(levers.get('excluded_holiday_dates', []))
        proc = subprocess.run(args, timeout=860, env=env)
        if proc.returncode != 0:
            raise RuntimeError(f"forecast.py exited {proc.returncode} — see the "
                                f"forecast.py output above in this same log stream for the traceback.")

        result_json, volume_error, anon = transform_to_weekly(
            os.path.join(OUTDIR, 'backtest_2025.tsv'),
            os.path.join(OUTDIR, 'forecast_output.tsv'),
            raw_history_path=RAW_INPUT, levers=levers)
        _total_wape(result_json)

        # Lets chat-api trace the currently-live forecast/latest.json (a
        # verbatim copy of a completed scenario's result.json, written by
        # approve_scenario()) back to the scenario_id whose explain/ data to read.
        previous, previous_skus = _comparison_history(RAW_INPUT, result_json['weeks'], anon)
        result_json['all']['lastYear'] = previous
        for sku, history in previous_skus.items():
            result_json['skus'][sku]['lastYear'] = history
        result_json['id'] = scenario_id
        result_json['holidayCalendar'] = country or 'JP'
        _write_json(f'orgs/{org_id}/scenarios/{scenario_id}/anon.json', anon)
        result_json['campaignPlanningReady'] = True

        _write_json(f'orgs/{org_id}/scenarios/{scenario_id}/result.json', result_json)

        # Best-effort — see compute_monthly_inventory()'s own docstring for
        # why this never raises. Written as its own object rather than
        # folded into result_json: it's a separate, occasionally-consumed
        # view (an "Inventory Planning" section, not every panel), and
        # keeping it out of result.json/forecast/latest.json means the
        # panels that DO need that file on every page load (Overview,
        # Forecasts, Scenarios) don't pay to fetch it every time.
        inventory_json = compute_monthly_inventory(RAW_INPUT, anon)
        if inventory_json is not None:
            _write_json(f'orgs/{org_id}/scenarios/{scenario_id}/inventory.json', inventory_json)
            print(f"INVENTORY_CALC: wrote orgs/{org_id}/scenarios/{scenario_id}/inventory.json")
        else:
            print(f"INVENTORY_CALC: compute_monthly_inventory returned None — nothing written")

        if inline_explain:
            # Small custom upload — --explain already ran inline above (fast,
            # never close to the timeout), so just aggregate + write it here.
            explain_by_sku = build_explain_by_sku(os.path.join(OUTDIR, 'forecast_explain.json'), anon)
            for sku, days in explain_by_sku.items():
                _write_json(f'orgs/{org_id}/scenarios/{scenario_id}/explain/{sku}.json', days)
        elif not custom_input_key and not levers and not config.get('discount_schemes'):
            # Full catalog run (the platform default) — --explain doesn't fit
            # inline at this scale (confirmed 2026-09-03: backtest ~240s + a
            # measured ~2.5s/explain-day meant the forward+explain phase alone
            # extrapolated to ~900s on its own, exceeding even Lambda's hard
            # ceiling). Explain is instead a separate, async, best-effort
            # enhancement: aprabot-explain-runner gets its own fresh Lambda
            # budget and reuses this run's best_iter (via
            # backtest_2025.meta.json) to refit an equivalent model without
            # redoing the expensive backtest. This scenario is already
            # 'completed' by the time it's invoked — if it fails, chat-api's
            # explain_forecast_day tool just reports quantitative attribution
            # as unavailable, nothing here depends on it succeeding.
            #
            # Only safe for the DEFAULT dataset — explain-runner has no
            # concept of custom_input_key, it always downloads the platform's
            # own raw/With_Price.tsv. Sending it here for a custom upload
            # would silently compute explain data against the WRONG dataset
            # and attribute it to this scenario. See the branch below for the
            # large-custom-upload case instead.
            meta_path = os.path.join(OUTDIR, 'backtest_2025.meta.json')
            meta = _read_local_json(meta_path, default={})
            best_iter = meta.get('best_iter')
            if best_iter is not None:
                try:
                    lam.invoke(
                        FunctionName=EXPLAIN_RUNNER_FUNCTION,
                        InvocationType='Event',
                        Payload=json.dumps({
                            'org_id': org_id,
                            'scenario_id': scenario_id,
                            'best_iter': best_iter,
                            'known_prices': known_prices,
                            'weather': weather,
                        }).encode('utf-8'),
                    )
                except Exception as exc:
                    # Best-effort — the main scenario result above already succeeded
                    # and must not be undone by an explain-enhancement hiccup.
                    print(f"EXPLAIN_INVOKE_WARNING[{scenario_id}]: {exc}")
            else:
                print(f"EXPLAIN_INVOKE_WARNING[{scenario_id}]: no best_iter in "
                      f"{meta_path}, skipping explain-runner invoke")
        else:
            # A custom upload too large for inline --explain, with no async
            # path that can correctly serve it (explain-runner only knows the
            # platform default — see comment above). Skip explain entirely
            # rather than risk it silently. The scenario still completes
            # normally with a real result; explain_forecast_day just reports
            # quantitative attribution as unavailable for it, same as any
            # other run explain-runner fails for.
            print(f"EXPLAIN_SKIPPED[{scenario_id}]: custom upload has "
                  f"{_count_series(RAW_INPUT)} series (> {INLINE_EXPLAIN_MAX_SERIES}), "
                  f"too large for inline --explain and explain-runner can't serve a "
                  f"custom dataset — completing without explain data.")

        config = _read_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', default={})
        config.update({
            'status': 'completed',
            'completed_at': _now(),
            'wape': result_json['overallWape'],
            'volume_error': volume_error,
        })
        _write_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', config)
        _update_index(org_id, scenario_id, {
            'status': 'completed',
            'wape': result_json['overallWape'],
            'volume_error': volume_error,
            'completed_at': config['completed_at'],
        })

    except Exception as exc:
        err = f"{exc}\n{traceback.format_exc()[-1500:]}"
        print(f"SCENARIO_RUN_ERROR[{scenario_id}]: {err}")
        # Best-effort status update — never let a failure here hide the
        # original exception above (it's already printed to CloudWatch).
        try:
            config = _read_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', default={})
            config.update({'status': 'failed', 'error': str(exc)[:500], 'failed_at': _now()})
            _write_json(f'orgs/{org_id}/scenarios/{scenario_id}/config.json', config)
            _update_index(org_id, scenario_id, {'status': 'failed', 'error': str(exc)[:500]})
        except Exception as inner_exc:
            print(f"SCENARIO_RUN_ERROR[{scenario_id}]: also failed to record status: {inner_exc}")

    return {'ok': True}
