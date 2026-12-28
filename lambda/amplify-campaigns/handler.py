import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import boto3
from boto3.dynamodb.conditions import Key, Attr
from botocore.exceptions import ClientError

from platform_clients import meta_mock as meta_client
from platform_clients import google_mock as google_client
from platform_clients import google_ads

s3  = boto3.client('s3')
ddb = boto3.resource('dynamodb')
secretsmanager = boto3.client('secretsmanager')
lam = boto3.client('lambda')
BUCKET = os.environ.get('BUCKET_NAME', 'aprabot-forecast-751835847089')
TABLE_NAME = os.environ.get('TABLE_NAME', 'aprabot-amplify')
table = ddb.Table(TABLE_NAME)


# A forecast SKU: an anonymised SKU-001, or the organization's own code.
SKU_PATTERN = r'SKU-\d{3,}|[A-Za-z0-9][A-Za-z0-9 ._-]{1,39}'


def _json_default(o):
    # boto3's DynamoDB resource API returns all numbers as Decimal — every
    # numeric attribute this Lambda writes (daily_budget_yen, version) is
    # always a plain int, so round-tripping through int() here is exact,
    # never a float-precision concern.
    if isinstance(o, Decimal):
        return int(o)
    raise TypeError(f'Object of type {type(o).__name__} is not JSON serializable')

PLATFORMS = {'meta': meta_client, 'google': google_client}
ALLOWED_OBJECTIVES = {'awareness', 'traffic', 'conversions', 'sales'}

# ---- organization scoping — identical copy to scenarios-api/handler.py's
# (no shared layer between Lambdas in this repo — see that file for the
# full rationale). ----
_FREE_EMAIL_DOMAINS = {
    'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
    'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'aol.com',
    'protonmail.com', 'proton.me', 'gmx.com', 'zoho.com',
}
_INTERNAL_EMAILS = {
    'rajat.mahajan.seattle@gmail.com', 'aprabot@gmail.com', 'apurvgsingh@gmail.com',
    'rishabhtrust@gmail.com', 'ifty.pfk2009@gmail.com',
}


def _org_id(email):
    email = (email or '').strip().lower()
    if email in _INTERNAL_EMAILS:
        return 'aprabot-internal'
    domain = email.split('@')[-1] if '@' in email else ''
    if not domain or domain in _FREE_EMAIL_DOMAINS:
        return 'user-' + hashlib.sha256(email.encode()).hexdigest()[:16]
    return domain


# Reuses the SAME members.json as scenarios-api — admin status is an
# org-level concept (who can approve a forecast scenario, who can spend real
# ad budget), not a per-module one. Deliberately not amplify/members.json.
def _members_key(org):
    return f'orgs/{org}/scenarios/members.json'


def _is_admin(org, email):
    members = _read_json(_members_key(org))
    if members is None:
        return True
    return (email or '').strip().lower() in members.get('admins', [])


CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
}


def _now():
    return datetime.now(timezone.utc).isoformat()


def _resp(status, body):
    return {'statusCode': status, 'headers': {**CORS, 'Content-Type': 'application/json'},
            'body': json.dumps(body, default=_json_default)}


def _read_json(key, default=None):
    try:
        obj = s3.get_object(Bucket=BUCKET, Key=key)
        return json.loads(obj['Body'].read().decode('utf-8'))
    except s3.exceptions.NoSuchKey:
        return default
    except s3.exceptions.ClientError:
        return default


def _write_json(key, data):
    s3.put_object(Bucket=BUCKET, Key=key, Body=json.dumps(data).encode('utf-8'),
                   ContentType='application/json')


def _claims(event):
    try:
        return event['requestContext']['authorizer']['jwt']['claims']
    except (KeyError, TypeError):
        return {}


# ---- limits — orgs/{org}/amplify/limits.json, same "absent = default"
# convention as scenarios/members.json. Server-side enforcement only —
# never trust a client-side disabled button for a real-money ceiling.
#
# Yen, not USD cents: forecast/latest.json's avgPrice is JPY (the underlying
# business is Japanese bottled-water demand — real per-unit prices in the
# 800-2000 range only make sense as yen, never USD). JPY has no commonly-used
# minor unit, so budgets here are plain integer yen throughout, no x100/÷100
# "cents" conversion anywhere in this module. ----
_DEFAULT_DAILY_BUDGET_YEN_MAX = 50000  # ¥50,000/day, conservative v1 default


def _budget_ceiling(org):
    limits = _read_json(f'orgs/{org}/amplify/limits.json')
    if limits is None:
        return _DEFAULT_DAILY_BUDGET_YEN_MAX
    return int(limits.get('daily_budget_yen_max', _DEFAULT_DAILY_BUDGET_YEN_MAX))


# ---- per-org SKU display labels — orgs/{org}/amplify/sku_labels.json, same
# "absent = default" convention as limits.json/members.json. Real,
# customer-entered, opt-in: the catalog itself is fully anonymized
# (SKU-001, no names/images anywhere in the pipeline) by deliberate policy,
# so this is the ONLY place a product gets a human label, and only if an
# org admin chooses to set one. Falls back to the plain SKU id — never a
# fabricated name/photo. ----
def _sku_labels_key(org):
    return f'orgs/{org}/amplify/sku_labels.json'


# ---- Shopify as a product-catalog/inventory data source (not an ad
# platform — it never joins PLATFORMS/the Campaign Builder). Resolving
# SKU-### -> a real product is necessarily a manual, org-admin pick (the
# forecast catalog is anonymized by design, so there's no shared identifier
# to auto-match against) — this just backs that pick with a real live
# Shopify catalog instead of free-text label entry. ----
SHOPIFY_API_VERSION = '2024-10'
_SHOPIFY_LINK_NEXT_RE = re.compile(r'<([^>]+)>;\s*rel="next"')


def _get_shopify_token(org):
    """(shop_domain, access_token) for this org's connected Shopify store,
    or (None, None) if not connected. Reads the same CONN#{platform} item +
    Secrets Manager token amplify-oauth writes — no shared library between
    Lambdas in this repo (see the _org_id comment above), so this is a
    small, deliberate duplicate of amplify-oauth's own connection read, not
    a new concept."""
    item = table.get_item(Key={'pk': f'ORG#{org}', 'sk': 'CONN#shopify'}).get('Item')
    if not item or item.get('status') != 'connected':
        return None, None
    shop = item.get('external_account_id')
    token_ref = item.get('token_ref')
    if not shop or not token_ref:
        return None, None
    token = secretsmanager.get_secret_value(SecretId=token_ref)['SecretString']
    return shop, token


def _shopify_api_get(url, token, _retries=2):
    """GET against Shopify's REST Admin API, rate-limit aware: reads back
    Shopify's own X-Shopify-Shop-Api-Call-Limit header ("used/limit" against
    its ~2 req/s leaky bucket) and sleeps briefly once we're close to the
    cap, and on a real 429 respects the Retry-After header and retries once
    rather than failing the whole crawl over a transient rate-limit hit."""
    req = urllib.request.Request(url, headers={'X-Shopify-Access-Token': token,
                                                 'Accept': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode('utf-8'))
            link = resp.headers.get('Link')
            limit_header = resp.headers.get('X-Shopify-Shop-Api-Call-Limit')
    except urllib.error.HTTPError as exc:
        if exc.code == 429 and _retries > 0:
            retry_after = float(exc.headers.get('Retry-After', 2))
            time.sleep(retry_after)
            return _shopify_api_get(url, token, _retries=_retries - 1)
        raise

    if limit_header:
        try:
            used, cap = (int(x) for x in limit_header.split('/'))
            if cap and used / cap > 0.8:
                time.sleep(0.5)  # let the leaky bucket drain before the next call
        except (ValueError, ZeroDivisionError):
            pass
    return body, link


# ---- Catalog cache + async sync. The crawl (paginate every product, batch
# inventory, paginate 60 days of orders) is fast for a small dev store but,
# at Shopify's own ~2 req/s rate limit, a real store can need 50-150+
# sequential calls — comfortably past API Gateway's hard, non-raisable 30s
# Lambda-proxy integration timeout. So the crawl never runs on a request/
# response path: it's a self-invoked async job (see handler()'s 'job' branch
# below), and the GET route just reads whatever it last cached. ----
def _shopify_catalog_cache_key(org):
    return f'orgs/{org}/amplify/shopify_catalog_cache.json'


def _shopify_catalog_status_key(org):
    return f'orgs/{org}/amplify/shopify_catalog_status.json'


def _invoke_shopify_catalog_sync_async(org):
    lam.invoke(
        FunctionName=os.environ.get('AWS_LAMBDA_FUNCTION_NAME', 'aprabot-amplify-campaigns'),
        InvocationType='Event',
        Payload=json.dumps({'job': 'shopify_catalog_sync', 'org': org}).encode('utf-8'),
    )


_SHOPIFY_PRODUCT_PAGE_SAFETY_CAP = 100  # 25,000 products — a safety ceiling against a
                                         # runaway loop, not a limit any real catalog
                                         # should ever actually hit
_SHOPIFY_ORDER_PAGE_SAFETY_CAP = 200    # 50,000 orders/60 days, same spirit


def run_shopify_catalog_sync(org):
    """The real crawl, run async (see handler()'s 'job' branch) — writes
    shopify_catalog_status.json (syncing -> completed/failed) and, on
    success, shopify_catalog_cache.json. Nothing is waiting synchronously
    for this to return, so it never returns anything meaningful to a caller;
    all real state lives in those two S3 objects."""
    status_key = _shopify_catalog_status_key(org)
    started_at = _now()
    _write_json(status_key, {'status': 'syncing', 'started_at': started_at})

    shop, token = _get_shopify_token(org)
    if not shop:
        _write_json(status_key, {'status': 'failed', 'error': 'Shopify is not connected',
                                  'started_at': started_at, 'completed_at': _now()})
        return

    try:
        products = []
        url = (f'https://{shop}/admin/api/{SHOPIFY_API_VERSION}/products.json'
               f'?limit=250&fields=id,title,image,variants')
        pages = 0
        while url and pages < _SHOPIFY_PRODUCT_PAGE_SAFETY_CAP:
            pages += 1
            data, link = _shopify_api_get(url, token)
            for p in data.get('products', []):
                products.append({
                    'id': p['id'], 'title': p.get('title'),
                    'image_url': (p.get('image') or {}).get('src'),
                    'variants': [
                        {'id': v['id'], 'title': v.get('title'), 'sku': v.get('sku'),
                         'inventory_item_id': v.get('inventory_item_id')}
                        for v in p.get('variants', [])
                    ],
                })
            m = _SHOPIFY_LINK_NEXT_RE.search(link or '')
            url = m.group(1) if m else None
        if url:  # exited only because the safety cap was hit, not because pagination ended
            print(f"SHOPIFY_SYNC_WARNING[{org}]: hit the {_SHOPIFY_PRODUCT_PAGE_SAFETY_CAP}-page "
                  f"product safety cap with more pages remaining — cached catalog is truncated")

        all_iids = [v['inventory_item_id'] for p in products for v in p['variants']
                     if v.get('inventory_item_id')]
        if all_iids:
            totals = _shopify_inventory_on_hand(shop, token, all_iids)
            for p in products:
                for v in p['variants']:
                    iid = v.get('inventory_item_id')
                    v['inventory_on_hand'] = totals.get(iid) if iid else None

        sales_currency = None
        try:
            sales, sales_currency = _shopify_recent_sales(shop, token, org=org)
            for p in products:
                for v in p['variants']:
                    s = sales.get(v['id'])
                    v['units_sold_60d'] = s['units'] if s else 0
                    v['revenue_60d'] = round(s['revenue'], 2) if s else 0.0
        except Exception as exc:
            # Best-effort — needs read_orders, which an org that connected
            # before this scope was added won't have yet. The real
            # catalog/inventory are still worth caching without sales columns.
            print(f"SHOPIFY_SALES_LOOKUP_FAILED[{org}]: {exc} — caching catalog without sales columns")

        cache = {'products': products, 'sales_window_days': _SHOPIFY_SALES_WINDOW_DAYS}
        if sales_currency:
            cache['sales_currency'] = sales_currency
        _write_json(_shopify_catalog_cache_key(org), cache)
        _write_json(status_key, {'status': 'completed', 'started_at': started_at,
                                  'completed_at': _now(), 'product_count': len(products)})
    except Exception as exc:
        print(f"SHOPIFY_SYNC_FAILED[{org}]: {exc}")
        _write_json(status_key, {'status': 'failed', 'error': str(exc)[:500],
                                  'started_at': started_at, 'completed_at': _now()})


def get_shopify_products(org):
    """Fast read of the cached catalog — see the module note above for why
    the actual crawl never runs here. Kicks off the first-ever sync for an
    org that's connected Shopify but never synced; otherwise always returns
    the current status alongside whatever's cached (which may be a little
    stale while a newer sync is in flight)."""
    shop, _token = _get_shopify_token(org)
    if not shop:
        return _resp(404, {'error': 'Shopify is not connected for this organization'})

    status = _read_json(_shopify_catalog_status_key(org))
    if status is None:
        _invoke_shopify_catalog_sync_async(org)
        return _resp(200, {'status': 'syncing', 'products': []})

    cache = _read_json(_shopify_catalog_cache_key(org), default={})
    body = {'status': status.get('status', 'idle'), 'last_synced_at': status.get('completed_at'),
            'products': cache.get('products', [])}
    if 'sales_currency' in cache:
        body['sales_currency'] = cache['sales_currency']
    if 'sales_window_days' in cache:
        body['sales_window_days'] = cache['sales_window_days']
    return _resp(200, body)


def trigger_shopify_catalog_sync(org):
    """POST target for the Products panel's Refresh button."""
    shop, _token = _get_shopify_token(org)
    if not shop:
        return _resp(404, {'error': 'Shopify is not connected for this organization'})
    status = _read_json(_shopify_catalog_status_key(org))
    if status and status.get('status') == 'syncing':
        return _resp(409, {'error': 'a sync is already in progress', 'status': 'syncing'})
    _invoke_shopify_catalog_sync_async(org)
    return _resp(200, {'status': 'syncing'})


_SHOPIFY_INVENTORY_IDS_PER_CALL = 50  # Shopify's own cap on inventory_item_ids per request


def _shopify_inventory_on_hand(shop, token, inventory_item_ids):
    """Real on-hand inventory for the given Shopify inventory_item_ids,
    summed across every location. Supplements — never replaces — the
    Cycle+Safety Stock methodology in latest_inventory.json: that's "how
    much *should* be stocked" from demand history, this is "how much
    really *is* on the shelf right now" from the store itself."""
    ids = [str(i) for i in inventory_item_ids]
    totals = {}
    for i in range(0, len(ids), _SHOPIFY_INVENTORY_IDS_PER_CALL):
        chunk = ids[i:i + _SHOPIFY_INVENTORY_IDS_PER_CALL]
        url = (f'https://{shop}/admin/api/{SHOPIFY_API_VERSION}/inventory_levels.json'
               f'?inventory_item_ids={",".join(chunk)}&limit=250')
        data, _link = _shopify_api_get(url, token)
        for lvl in data.get('inventory_levels', []):
            iid = lvl['inventory_item_id']
            totals[iid] = totals.get(iid, 0) + (lvl.get('available') or 0)
    return totals


_SHOPIFY_SALES_WINDOW_DAYS = 60  # Shopify's own default Orders API window without
                                   # the separately-approved read_all_orders scope


def _shopify_recent_sales(shop, token, org=None):
    """Real units sold + revenue per variant, from real orders in the last
    _SHOPIFY_SALES_WINDOW_DAYS days — genuine historic sales, not a demand
    estimate. Longer history needs Shopify's own read_all_orders approval
    (a separate "protected customer data" review, not just an OAuth scope
    change), out of scope here. Returns ({variant_id: {units, revenue}},
    currency) — currency is the shop's own code (e.g. "USD"), read off the
    first order seen, since line-item prices aren't otherwise labeled."""
    since = (datetime.now(timezone.utc) - timedelta(days=_SHOPIFY_SALES_WINDOW_DAYS)).strftime('%Y-%m-%dT%H:%M:%SZ')
    url = (f'https://{shop}/admin/api/{SHOPIFY_API_VERSION}/orders.json'
           f'?status=any&created_at_min={since}&limit=250&fields=id,currency,line_items')
    sales = {}
    currency = None
    pages = 0
    while url and pages < _SHOPIFY_ORDER_PAGE_SAFETY_CAP:
        pages += 1
        data, link = _shopify_api_get(url, token)
        for order in data.get('orders', []):
            currency = currency or order.get('currency')
            for li in order.get('line_items', []):
                vid = li.get('variant_id')
                if vid is None:
                    continue
                qty = li.get('quantity') or 0
                price = float(li.get('price') or 0)
                entry = sales.setdefault(vid, {'units': 0, 'revenue': 0.0})
                entry['units'] += qty
                entry['revenue'] += qty * price
        m = _SHOPIFY_LINK_NEXT_RE.search(link or '')
        url = m.group(1) if m else None
    if url:  # exited only because the safety cap was hit, not because pagination ended
        print(f"SHOPIFY_SYNC_WARNING[{org}]: hit the {_SHOPIFY_ORDER_PAGE_SAFETY_CAP}-page "
              f"order safety cap with more pages remaining — 60-day sales figures are undercounted")
    return sales, currency


def get_sku_labels(org):
    labels = _read_json(_sku_labels_key(org), default={})
    linked = {sku: info['shopify_inventory_item_id'] for sku, info in labels.items()
              if info.get('shopify_inventory_item_id')}
    if linked:
        shop, token = _get_shopify_token(org)
        if shop:
            try:
                totals = _shopify_inventory_on_hand(shop, token, linked.values())
                for sku, iid in linked.items():
                    on_hand = totals.get(int(iid)) if str(iid).isdigit() else totals.get(iid)
                    if on_hand is not None:
                        labels[sku] = {**labels[sku], 'shopify_inventory_on_hand': on_hand}
            except Exception as exc:
                # Best-effort enrichment — the label data itself (real,
                # already persisted) must still come back even if Shopify's
                # API is down/rate-limited right now.
                print(f"SHOPIFY_INVENTORY_LOOKUP_FAILED[{org}]: {exc}")
    return _resp(200, labels)


def put_sku_labels(org, caller_email, event):
    if not _is_admin(org, caller_email):
        return _resp(403, {'error': 'only an admin can edit product labels for this organization'})
    try:
        body = json.loads(event.get('body') or '{}')
    except json.JSONDecodeError:
        return _resp(400, {'error': 'invalid JSON body'})

    sku = (body.get('sku') or '').strip()
    if not re.fullmatch(SKU_PATTERN, sku):
        return _resp(400, {'error': 'sku must be a forecast SKU code'})
    label = (body.get('label') or '').strip()[:120]
    image_url = (body.get('image_url') or '').strip()[:500]
    if image_url and not image_url.startswith('https://'):
        return _resp(400, {'error': 'image_url must be an https:// URL'})
    # Set when this label came from the Shopify picker rather than manual
    # entry — opaque ids, just stored as given, no format validation beyond
    # length (they're never interpreted locally, only echoed back to
    # Shopify's own API on later inventory lookups).
    shopify_product_id = (str(body.get('shopify_product_id') or '').strip()[:64]) or None
    shopify_variant_id = (str(body.get('shopify_variant_id') or '').strip()[:64]) or None
    shopify_inventory_item_id = (str(body.get('shopify_inventory_item_id') or '').strip()[:64]) or None

    labels = _read_json(_sku_labels_key(org), default={})
    if label or image_url:
        labels[sku] = {
            'label': label, 'image_url': image_url,
            'source': 'shopify' if shopify_product_id else 'manual',
            'shopify_product_id': shopify_product_id,
            'shopify_variant_id': shopify_variant_id,
            'shopify_inventory_item_id': shopify_inventory_item_id,
            'updated_by': caller_email, 'updated_at': _now(),
        }
    else:
        labels.pop(sku, None)  # both fields cleared — revert to the plain SKU id
    _write_json(_sku_labels_key(org), labels)
    return _resp(200, labels.get(sku, {}))


# ---- Manual catalog — orgs/{org}/amplify/manual_catalog.json. Fully
# independent of both the forecast-SKU system and Shopify: a plain list of
# products an admin types in directly (name + optional image), for orgs
# with no Shopify connection, or products Shopify doesn't have. Same
# "absent = default (empty)" convention as sku_labels.json/limits.json. ----
def _manual_catalog_key(org):
    return f'orgs/{org}/amplify/manual_catalog.json'


def get_manual_catalog(org):
    return _resp(200, _read_json(_manual_catalog_key(org), default={}))


def create_manual_catalog_item(org, caller_email, event):
    if not _is_admin(org, caller_email):
        return _resp(403, {'error': 'only an admin can edit the manual catalog for this organization'})
    try:
        body = json.loads(event.get('body') or '{}')
    except json.JSONDecodeError:
        return _resp(400, {'error': 'invalid JSON body'})

    name = (body.get('name') or '').strip()[:120]
    if not name:
        return _resp(400, {'error': 'name is required'})
    image_url = (body.get('image_url') or '').strip()[:500]
    if image_url and not image_url.startswith('https://'):
        return _resp(400, {'error': 'image_url must be an https:// URL'})

    catalog = _read_json(_manual_catalog_key(org), default={})
    item_id = uuid.uuid4().hex[:12]
    now = _now()
    catalog[item_id] = {'id': item_id, 'name': name, 'image_url': image_url,
                         'created_by': caller_email, 'created_at': now, 'updated_at': now}
    _write_json(_manual_catalog_key(org), catalog)
    return _resp(201, catalog[item_id])


def update_manual_catalog_item(org, item_id, caller_email, event):
    if not _is_admin(org, caller_email):
        return _resp(403, {'error': 'only an admin can edit the manual catalog for this organization'})
    try:
        body = json.loads(event.get('body') or '{}')
    except json.JSONDecodeError:
        return _resp(400, {'error': 'invalid JSON body'})

    catalog = _read_json(_manual_catalog_key(org), default={})
    item = catalog.get(item_id)
    if item is None:
        return _resp(404, {'error': 'catalog item not found'})

    if 'name' in body:
        name = (body['name'] or '').strip()[:120]
        if not name:
            return _resp(400, {'error': 'name cannot be empty'})
        item['name'] = name
    if 'image_url' in body:
        image_url = (body['image_url'] or '').strip()[:500]
        if image_url and not image_url.startswith('https://'):
            return _resp(400, {'error': 'image_url must be an https:// URL'})
        item['image_url'] = image_url
    item['updated_by'] = caller_email
    item['updated_at'] = _now()
    _write_json(_manual_catalog_key(org), catalog)
    return _resp(200, item)


def delete_manual_catalog_item(org, item_id, caller_email):
    if not _is_admin(org, caller_email):
        return _resp(403, {'error': 'only an admin can edit the manual catalog for this organization'})
    catalog = _read_json(_manual_catalog_key(org), default={})
    if item_id not in catalog:
        return _resp(404, {'error': 'catalog item not found'})
    del catalog[item_id]
    _write_json(_manual_catalog_key(org), catalog)
    return _resp(200, {'deleted': item_id})


# ---- DynamoDB item helpers (first table in this stack — see the Amplify
# plan for why: campaign edits/pauses genuinely race with the scheduled sync
# worker, which S3's last-write-wins JSON blobs can't safely arbitrate). ----
def _campaign_sk(platform, campaign_id):
    return f'CAMP#{platform}#{campaign_id}'


def _get_campaign_item(org, platform, campaign_id):
    resp = table.get_item(Key={'pk': f'ORG#{org}', 'sk': _campaign_sk(platform, campaign_id)})
    return resp.get('Item')


def _write_audit(org, action, actor_email, entity_type, entity_id, platform,
                  before, after, result, platform_request_id=None):
    """Append-only, written synchronously right after the action completes —
    unlike scenario-runner's best-effort insights invoke, a real-money
    action's audit entry must fail loud (raise), not degrade silently, since
    it's the only record of who changed a live ad budget/status."""
    table.put_item(Item={
        'pk': f'ORG#{org}',
        'sk': f"AUDIT#{_now()}#{uuid.uuid4().hex[:8]}",
        'entity_type': 'audit',
        'action': action,
        'actor_email': actor_email,
        'target_entity_type': entity_type,
        'target_entity_id': entity_id,
        'platform': platform,
        'before': before,
        'after': after,
        'result': result,
        'platform_request_id': platform_request_id,
    })


def list_campaigns(org):
    resp = table.query(
        KeyConditionExpression=Key('pk').eq(f'ORG#{org}') & Key('sk').begins_with('CAMP#'),
    )
    items = sorted(resp.get('Items', []), key=lambda i: i.get('created_at', ''), reverse=True)
    return _resp(200, {'campaigns': items})


def create_campaign(org, caller_email, event, dry_run=False):
    try:
        body = json.loads(event.get('body') or '{}')
    except json.JSONDecodeError:
        return _resp(400, {'error': 'invalid JSON body'})

    name = (body.get('name') or '').strip()
    platform = (body.get('platform') or '').strip().lower()
    objective = (body.get('objective') or '').strip().lower()
    sku = (body.get('sku') or '').strip() or None  # which product this campaign promotes —
                                                    # optional (a campaign created from scratch,
                                                    # not from an AI Opportunity, may not target one
                                                    # specific SKU), but required for Phase B's
                                                    # feedback loop to attribute spend to a SKU.
    try:
        daily_budget_yen = int(body.get('daily_budget_yen', 0))
    except (TypeError, ValueError):
        return _resp(400, {'error': 'daily_budget_yen must be an integer'})
    try:
        duration_days = int(body.get('duration_days', _DEFAULT_CAMPAIGN_DURATION_DAYS))
    except (TypeError, ValueError):
        return _resp(400, {'error': 'duration_days must be an integer'})

    if not name:
        return _resp(400, {'error': 'name is required'})
    if platform not in PLATFORMS:
        return _resp(400, {'error': f'platform must be one of {sorted(PLATFORMS)}'})
    if objective not in ALLOWED_OBJECTIVES:
        return _resp(400, {'error': f'objective must be one of {sorted(ALLOWED_OBJECTIVES)}'})
    if sku is not None and not re.fullmatch(SKU_PATTERN, sku):
        return _resp(400, {'error': 'sku must be a forecast SKU code'})
    if daily_budget_yen <= 0:
        return _resp(400, {'error': 'daily_budget_yen must be positive'})
    if duration_days <= 0:
        return _resp(400, {'error': 'duration_days must be positive'})
    ceiling = _budget_ceiling(org)
    if daily_budget_yen > ceiling:
        return _resp(400, {'error': f'daily_budget_yen exceeds this organization\'s cap '
                                     f'({ceiling} yen/day) — see Settings to request a higher limit'})

    if dry_run:
        return _resp(200, {'dry_run': True, 'would_create': {
            'name': name, 'platform': platform, 'objective': objective,
            'sku': sku, 'daily_budget_yen': daily_budget_yen, 'duration_days': duration_days,
        }})

    campaign_id = uuid.uuid4().hex[:16]
    now = _now()
    end_date = (datetime.now(timezone.utc) + timedelta(days=duration_days)).date().isoformat()
    item = {
        'pk': f'ORG#{org}',
        'sk': _campaign_sk(platform, campaign_id),
        'entity_type': 'campaign',
        'campaign_id': campaign_id,
        'platform': platform,
        'name': name,
        'objective': objective,
        'sku': sku,
        'daily_budget_yen': daily_budget_yen,
        'duration_days': duration_days,
        'start_date': now[:10],
        'end_date': end_date,
        'status': 'draft',
        'external_id': None,
        'version': 1,
        'pending_write': True,  # claimed immediately — cleared below once the platform call resolves
        'created_by': caller_email,
        'created_at': now,
        'updated_at': now,
        'gsi1pk': f'PLATFORM#{platform}#STATUS#draft',
        'gsi1sk': f'ORG#{org}#{campaign_id}',
    }
    table.put_item(Item=item)

    client = PLATFORMS[platform]
    try:
        platform_result = client.create_campaign(connection=None, campaign=item)
        item['external_id'] = platform_result['external_id']
        item['status'] = 'active'
        item['pending_write'] = False
        item['gsi1pk'] = f'PLATFORM#{platform}#STATUS#active'
        item['updated_at'] = _now()
        table.put_item(Item=item)
        _write_audit(org, 'create', caller_email, 'campaign', campaign_id, platform,
                      before=None, after=item, result='success',
                      platform_request_id=platform_result.get('external_id'))
        return _resp(201, item)
    except Exception as exc:
        # Left pending_write=true on purpose — see the Amplify plan's
        # idempotency section. Local state never assumes the platform call
        # actually failed vs. just timed out on our end; a retry/reconcile
        # path (manual, or the sync worker) must re-check platform truth
        # rather than trusting this local row.
        _write_audit(org, 'create', caller_email, 'campaign', campaign_id, platform,
                      before=None, after=item, result='failed')
        return _resp(502, {'error': f'platform call failed: {exc}', 'campaign_id': campaign_id,
                            'note': 'campaign record was created locally but the platform call '
                                     'failed — retry the same campaign_id rather than creating a new one'})


def get_campaign(org, platform, campaign_id):
    item = _get_campaign_item(org, platform, campaign_id)
    if item is None:
        return _resp(404, {'error': 'campaign not found'})
    return _resp(200, item)


def update_campaign(org, platform, campaign_id, caller_email, event):
    try:
        body = json.loads(event.get('body') or '{}')
    except json.JSONDecodeError:
        return _resp(400, {'error': 'invalid JSON body'})

    item = _get_campaign_item(org, platform, campaign_id)
    if item is None:
        return _resp(404, {'error': 'campaign not found'})
    if item.get('pending_write'):
        return _resp(409, {'error': 'this campaign has a write in progress — try again shortly'})

    patch = {}
    if 'name' in body:
        patch['name'] = (body['name'] or '').strip()
        if not patch['name']:
            return _resp(400, {'error': 'name cannot be empty'})
    if 'daily_budget_yen' in body:
        try:
            patch['daily_budget_yen'] = int(body['daily_budget_yen'])
        except (TypeError, ValueError):
            return _resp(400, {'error': 'daily_budget_yen must be an integer'})
        if patch['daily_budget_yen'] <= 0:
            return _resp(400, {'error': 'daily_budget_yen must be positive'})
        ceiling = _budget_ceiling(org)
        if patch['daily_budget_yen'] > ceiling:
            return _resp(400, {'error': f'daily_budget_yen exceeds this organization\'s cap '
                                         f'({ceiling} yen/day)'})
    if not patch:
        return _resp(400, {'error': 'no editable fields in request body'})

    before = dict(item)
    try:
        # Optimistic lock: claim pending_write, bump version, only succeeds
        # if nothing else has touched this row since we read it above.
        table.update_item(
            Key={'pk': item['pk'], 'sk': item['sk']},
            UpdateExpression='SET pending_write = :true',
            ConditionExpression=Attr('version').eq(item['version']) & Attr('pending_write').eq(False),
            ExpressionAttributeValues={':true': True},
        )
    except ClientError as exc:
        if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
            return _resp(409, {'error': 'campaign was modified concurrently — reload and retry'})
        raise

    client = PLATFORMS[platform]
    try:
        client.update_campaign(connection=None, external_id=item.get('external_id'), patch=patch)
        after = dict(item)
        after.update(patch)
        after['version'] = item['version'] + 1
        after['pending_write'] = False
        after['updated_at'] = _now()
        table.put_item(Item=after)
        _write_audit(org, 'update', caller_email, 'campaign', campaign_id, platform,
                      before=before, after=after, result='success')
        return _resp(200, after)
    except Exception as exc:
        _write_audit(org, 'update', caller_email, 'campaign', campaign_id, platform,
                      before=before, after=None, result='failed')
        # Leave pending_write=true — same reconciliation story as create_campaign.
        return _resp(502, {'error': f'platform call failed: {exc}'})


def _set_campaign_status(org, platform, campaign_id, caller_email, new_status):
    """Shared by pause/resume — own dedicated routes (not a generic PATCH),
    same reasoning as /scenarios/{id}/approve being its own route: a status
    transition needs its own guardrail/audit semantics, not a bag-of-fields edit."""
    item = _get_campaign_item(org, platform, campaign_id)
    if item is None:
        return _resp(404, {'error': 'campaign not found'})
    if item.get('pending_write'):
        return _resp(409, {'error': 'this campaign has a write in progress — try again shortly'})
    if item.get('status') == new_status:
        return _resp(200, item)  # already in the desired state — no-op, not an error

    before = dict(item)
    try:
        table.update_item(
            Key={'pk': item['pk'], 'sk': item['sk']},
            UpdateExpression='SET pending_write = :true',
            ConditionExpression=Attr('version').eq(item['version']) & Attr('pending_write').eq(False),
            ExpressionAttributeValues={':true': True},
        )
    except ClientError as exc:
        if exc.response['Error']['Code'] == 'ConditionalCheckFailedException':
            return _resp(409, {'error': 'campaign was modified concurrently — reload and retry'})
        raise

    client = PLATFORMS[platform]
    try:
        client.set_status(connection=None, external_id=item.get('external_id'), status=new_status)
        after = dict(item)
        after['status'] = new_status
        after['version'] = item['version'] + 1
        after['pending_write'] = False
        after['updated_at'] = _now()
        after['gsi1pk'] = f'PLATFORM#{platform}#STATUS#{new_status}'
        table.put_item(Item=after)
        _write_audit(org, new_status, caller_email, 'campaign', campaign_id, platform,
                      before=before, after=after, result='success')
        return _resp(200, after)
    except Exception as exc:
        _write_audit(org, new_status, caller_email, 'campaign', campaign_id, platform,
                      before=before, after=None, result='failed')
        return _resp(502, {'error': f'platform call failed: {exc}'})


def list_audit(org):
    resp = table.query(
        KeyConditionExpression=Key('pk').eq(f'ORG#{org}') & Key('sk').begins_with('AUDIT#'),
        ScanIndexForward=False,  # newest first
    )
    return _resp(200, {'entries': resp.get('Items', [])})


# ============================================================================
# AI Opportunities recommendation engine
#
# Every number here is derived from real data already in this app
# (forecast/latest.json, forecast/latest_inventory.json) via a transparent,
# documented heuristic — never Bedrock-generated, never a placeholder. The
# constants below ARE the model; they're named and explained so they can be
# tuned later against real outcomes, not buried as magic numbers.
# ============================================================================

# Ad-economics assumptions — standard Japanese paid-social e-commerce
# benchmarks, in yen (see the currency note on _DEFAULT_DAILY_BUDGET_YEN_MAX
# above — avgPrice is JPY, so every assumption here must be too; mixing a
# USD-denominated CPM against yen prices is exactly the bug that produced an
# absurd ~56x ROAS before this was caught and fixed). Revisit these once
# real campaign performance data (from amplify-sync-worker) accumulates —
# until then this is a deliberately moderate, credible estimate, not tuned
# to produce impressive-looking numbers.
_ASSUMED_CPM_YEN = 300      # ¥300 per 1,000 impressions
_ASSUMED_CTR = 0.01         # 1% click-through rate
_ASSUMED_CVR = 0.03         # 3% click-to-purchase conversion rate
_PREDICTION_BAND = 0.20     # +/-20% range around the point estimate, shown
                            # as a range rather than false single-number precision
_MIN_ROAS_TO_RECOMMEND = 1.0  # never recommend a campaign the heuristic itself predicts loses money

# Archetype thresholds.
_GROWTH_TREND_THRESHOLD_PCT = 10.0   # forward trend must beat this to count as "growing"
_MIN_HEALTHY_WEEKS_OF_SUPPLY = 2.0   # below this, don't advertise — you'd just stock out faster
_OVERSTOCK_WEEKS_OF_SUPPLY = 8.0     # above this, there's real excess to move

# Suggested budget = this fraction of the SKU's own near-term forecasted
# revenue — a conservative ad-spend-to-revenue ratio, not a cap on what the
# org could spend (the org's own daily budget ceiling, _budget_ceiling(),
# is the real enforcement; this just sizes a reasonable starting suggestion).
_BUDGET_REVENUE_FRACTION = 0.15
_DEFAULT_CAMPAIGN_DURATION_DAYS = 14
_NEAR_TERM_WEEKS = 4  # "next month" window for trend/inventory sizing

_CONFIDENCE_BY_TIER = {'High': 90, 'Medium': 70, 'Lower': 50}


def _forecast_sku_stats(forecast):
    """Port of js/main.js's computeForwardStats() SKU-ranking pattern (volume-
    tiered confidence, trend vs. a trailing window of equal length) — reused
    here rather than reinvented, so a SKU's "trend"/"confidence" means the
    same thing everywhere in the product, not two different definitions in
    two different places."""
    weeks = forecast['weeks']
    bt = forecast.get('backtestWeeks', len(weeks))
    total_weeks = len(weeks)
    fwd_weeks = total_weeks - bt
    trail_win = min(fwd_weeks, bt) or 1

    def sum_range(arr, s, e):
        return sum((x or 0) for x in arr[max(0, s):e])

    rows = {}
    for sku, o in forecast['skus'].items():
        a, f = o['a'], o['f']
        backtest_vol = sum_range(a, 0, bt)
        if backtest_vol <= 0:
            continue
        trailing_actual = sum_range(a, bt - trail_win, bt)
        forward_forecast_all = sum_range(f, bt, total_weeks) if fwd_weeks else 0
        trend_pct = (100 * (forward_forecast_all - trailing_actual) / trailing_actual
                     if trailing_actual else None)
        near_term_forecast = sum_range(f, bt, bt + _NEAR_TERM_WEEKS)
        rows[sku] = {
            'backtest_vol': backtest_vol, 'trend_pct': trend_pct,
            'near_term_forecast': near_term_forecast, 'avg_price': o.get('avgPrice'),
        }

    by_vol = sorted(rows.items(), key=lambda kv: kv[1]['backtest_vol'], reverse=True)
    n = len(by_vol) or 1
    for i, (sku, row) in enumerate(by_vol):
        pct = i / n
        row['confidence_tier'] = 'High' if pct < 0.15 else 'Medium' if pct < 0.5 else 'Lower'
    return rows


def _sku_inventory_total(inventory, sku):
    """Most recent month's inventory total for a SKU, summed across every
    postal code — inventory/latest_inventory.json's own grain is SKU x ZIP x
    month (lambda/scenario-runner/handler.py's compute_monthly_inventory());
    this app only ever needs the SKU-level current total."""
    by_zip = (inventory.get('bySku', {}).get(sku) or {}).get('byZip', {})
    if not by_zip:
        return None
    total = 0.0
    for zip_data in by_zip.values():
        series = zip_data.get('total') or []
        if series:
            total += series[-1]  # most recent month
    return total


def get_recommendations(org):
    forecast = _read_json(f'orgs/{org}/forecast/latest.json')
    if forecast is None:
        return _resp(200, {'recommendations': [],
                            'note': 'no approved forecast yet for this organization'})
    inventory = _read_json(f'orgs/{org}/forecast/latest_inventory.json', default={})
    labels = _read_json(_sku_labels_key(org), default={})
    stats = _forecast_sku_stats(forecast)

    recs = []
    for sku, row in stats.items():
        near_term = row['near_term_forecast']
        avg_price = row['avg_price']
        if not avg_price or near_term <= 0:
            continue  # nothing to size a budget/ROAS estimate from

        inv_total = _sku_inventory_total(inventory, sku)
        avg_weekly_near_term = near_term / _NEAR_TERM_WEEKS
        weeks_of_supply = (inv_total / avg_weekly_near_term
                           if inv_total is not None and avg_weekly_near_term > 0 else None)

        trend_pct = row['trend_pct']
        archetype = None
        why = []
        if weeks_of_supply is not None and weeks_of_supply > _OVERSTOCK_WEEKS_OF_SUPPLY:
            archetype = 'clear_overstock'
            why = [
                f'Inventory is at {weeks_of_supply:.1f} weeks of supply — well above near-term '
                f'forecasted demand ({_OVERSTOCK_WEEKS_OF_SUPPLY:.0f}-week threshold)',
                'Advertising now can help move excess stock before it ages further',
            ]
        elif (trend_pct is not None and trend_pct > _GROWTH_TREND_THRESHOLD_PCT
              and (weeks_of_supply is None or weeks_of_supply >= _MIN_HEALTHY_WEEKS_OF_SUPPLY)):
            archetype = 'growth'
            why = [
                f'Demand is forecasted to grow {trend_pct:.1f}% over the current forward horizon',
                (f'Inventory ({weeks_of_supply:.1f} weeks of supply) is healthy — not a constraint '
                 'on fulfilling increased demand') if weeks_of_supply is not None
                else 'No inventory constraint data available for this SKU',
            ]
        if archetype is None:
            continue

        ceiling = _budget_ceiling(org)
        revenue_window_yen = near_term * avg_price
        suggested_total_yen = round(revenue_window_yen * _BUDGET_REVENUE_FRACTION)
        suggested_daily_yen = min(
            round(suggested_total_yen / _DEFAULT_CAMPAIGN_DURATION_DAYS), ceiling)
        suggested_total_yen = suggested_daily_yen * _DEFAULT_CAMPAIGN_DURATION_DAYS

        impressions = suggested_total_yen / _ASSUMED_CPM_YEN * 1000
        clicks = impressions * _ASSUMED_CTR
        purchases_point = clicks * _ASSUMED_CVR
        predicted_revenue_yen = purchases_point * avg_price
        roas = (predicted_revenue_yen / suggested_total_yen) if suggested_total_yen else None

        # Don't surface a recommendation the heuristic itself predicts would
        # lose money — "advertise this" should never come with a sub-1x
        # predicted return attached, that's self-contradictory advice.
        if roas is None or roas < _MIN_ROAS_TO_RECOMMEND:
            continue

        confidence_tier = row['confidence_tier']
        why.append(f'Using "{confidence_tier}" confidence, based on this SKU\'s sales-volume rank '
                    f'among the catalog')
        why.append(f'Predicted purchases assume a ¥{_ASSUMED_CPM_YEN:.0f} CPM, '
                    f'{_ASSUMED_CTR*100:.1f}% click-through, and {_ASSUMED_CVR*100:.0f}% conversion '
                    f'rate — industry-benchmark estimates, not measured from this organization\'s '
                    f'own ad history yet')

        label_info = labels.get(sku, {})
        recs.append({
            'sku': sku,
            'label': label_info.get('label') or sku,
            'image_url': label_info.get('image_url') or None,
            'archetype': archetype,
            'priority': 'high' if archetype == 'growth' else 'watch',
            'suggested_daily_budget_yen': suggested_daily_yen,
            'suggested_total_budget_yen': suggested_total_yen,
            'suggested_duration_days': _DEFAULT_CAMPAIGN_DURATION_DAYS,
            'predicted_purchases_low': round(purchases_point * (1 - _PREDICTION_BAND)),
            'predicted_purchases_high': round(purchases_point * (1 + _PREDICTION_BAND)),
            'predicted_roas': round(roas, 1) if roas is not None else None,
            'confidence_pct': _CONFIDENCE_BY_TIER[confidence_tier],
            'trend_pct': round(trend_pct, 1) if trend_pct is not None else None,
            'weeks_of_supply': round(weeks_of_supply, 1) if weeks_of_supply is not None else None,
            'why': why,
        })

    # High-priority (growth) opportunities first, then by predicted ROAS —
    # surfaces the most convincing cases at the top, same spirit as the
    # existing report's "fastest movers" ranking.
    recs.sort(key=lambda r: (r['priority'] != 'high', -(r['predicted_roas'] or 0)))
    return _resp(200, {'recommendations': recs})


def get_campaign_performance(org, platform, campaign_id):
    """Aggregates the write-once daily snapshots amplify-sync-worker already
    writes (orgs/{org}/amplify/performance/{platform}/{campaign_id}/{date}.json)
    into a time series for the Results panel — this reads data that's been
    populating since Milestone 0, no new write path needed here."""
    item = _get_campaign_item(org, platform, campaign_id)
    if item is None:
        return _resp(404, {'error': 'campaign not found'})

    prefix = f'orgs/{org}/amplify/performance/{platform}/{campaign_id}/'
    days = []
    paginator = s3.get_paginator('list_objects_v2')
    for page in paginator.paginate(Bucket=BUCKET, Prefix=prefix):
        for obj in page.get('Contents', []):
            snapshot = _read_json(obj['Key'])
            if snapshot:
                days.append(snapshot)
    days.sort(key=lambda d: d['date'])

    totals = {k: sum(d.get(k, 0) for d in days) for k in
              ('impressions', 'clicks', 'spend_yen', 'conversions')}
    return _resp(200, {'campaign_id': campaign_id, 'platform': platform,
                        'days': days, 'totals': totals})


def _plans_response(org, email):
    items = []
    query = {'KeyConditionExpression': Key('pk').eq(f'ORG#{org}') & Key('sk').begins_with('PLAN#'),
             'ConsistentRead': True}
    while True:
        page = table.query(**query)
        items.extend(page.get('Items', []))
        if not page.get('LastEvaluatedKey'):
            break
        query['ExclusiveStartKey'] = page['LastEvaluatedKey']
    gads = _read_json(_google_ads_settings_key(org)) or {}
    return _resp(200, {'plans': [_public_plan(p) for p in sorted(items, key=lambda p: p['code'])],
                       'can_edit': _is_admin(org, email),
                       'google_ads': {'ready': bool(gads.get('customer_id') and gads.get('mode') == 'test'),
                                      'currency': gads.get('currency')}})


def _public_plan(plan):
    return {k: v for k, v in plan.items() if k not in ('pk', 'sk', 'forecast_id')}


def _plan_date(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        raise ValueError('Dates must use YYYY-MM-DD.')
    return datetime.strptime(value, '%Y-%m-%d').date()


def _plan_fields(org, body):
    def required_text(field, limit):
        value = body.get(field)
        if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
            raise ValueError(f'{field.replace("_", " ").capitalize()} is required (max {limit} characters).')
        return value.strip()

    name = required_text('name', 120)
    objective = required_text('objective', 40)
    platform = body.get('platform')
    if platform not in ('meta', 'google'):
        raise ValueError('Choose Meta or Google.')
    budget = body.get('daily_budget_yen')
    if type(budget) is not int or not 1 <= budget <= _budget_ceiling(org):
        raise ValueError('Enter a whole-yen daily budget within the organization limit.')
    start, end = _plan_date(body.get('start_date')), _plan_date(body.get('end_date'))
    if not 0 <= (end - start).days < 364:
        raise ValueError('Campaign dates must span between 1 and 364 days.')

    scope = body.get('scope')
    if not isinstance(scope, list) or not 1 <= len(scope) <= 20:
        raise ValueError('Add between 1 and 20 scope lines.')
    lines = []
    for line in scope:
        if not isinstance(line, dict):
            raise ValueError('Invalid scope line.')
        sku = line.get('sku')
        if not isinstance(sku, str) or not re.fullmatch(SKU_PATTERN, sku):
            raise ValueError('Enter a forecast SKU (for example SKU-001).')
        postal = line.get('postal_codes')
        if not isinstance(postal, list) or not 1 <= len(postal) <= 100 or any(
                not isinstance(v, str) or not re.fullmatch(r'[A-Z0-9 -]{2,12}', v) for v in postal):
            raise ValueError('Enter up to 100 postal codes per scope line.')
        share = line.get('share')
        if type(share) is not int or not 1 <= share <= 100:
            raise ValueError('Use a whole-number spend share from 1 to 100.')
        line_start, line_end = _plan_date(line.get('start_date')), _plan_date(line.get('end_date'))
        if not start <= line_start <= line_end <= end:
            raise ValueError('Each scope line must fall within the campaign dates.')
        lines.append({'sku': sku, 'postal_codes': list(dict.fromkeys(postal)), 'share': share,
                      'start_date': line_start.isoformat(), 'end_date': line_end.isoformat()})

    shares = {}
    day = start
    while day <= end:
        label = day.isoformat()
        shares[label] = sum(line['share'] for line in lines if line['start_date'] <= label <= line['end_date'])
        day += timedelta(days=1)
    if any(total != 100 for total in shares.values()):
        raise ValueError('Active scope lines must allocate 100% of spend on each campaign day.')
    return {'name': name, 'platform': platform, 'objective': objective, 'daily_budget_yen': budget,
            'start_date': start.isoformat(), 'end_date': end.isoformat(), 'scope': lines}


_MATCH_TYPES = ('BROAD', 'PHRASE', 'EXACT')


def _ad_fields(ad, required):
    """The Google ad group and responsive search ad for a plan. Limits are
    Google's own: 3-15 headlines of up to 30 characters, 2-4 descriptions
    of up to 90, display paths of up to 15, keywords of up to 80 characters
    and 10 words. A draft may leave the whole section empty; a Google plan
    must have it filled in to be committed (required=True)."""
    if ad in (None, {}):
        if required:
            raise ValueError('Add the ad group and ad (final URL, keywords, headlines and descriptions) before committing a Google plan.')
        return None
    if not isinstance(ad, dict):
        raise ValueError('Invalid ad details.')

    def texts(field, low, high, limit, label):
        values = ad.get(field) or []
        if not isinstance(values, list) or any(not isinstance(v, str) for v in values):
            raise ValueError(f'Invalid {label}.')
        values = list(dict.fromkeys(v.strip() for v in values if v.strip()))
        if not low <= len(values) <= high:
            raise ValueError(f'Add {low} to {high} {label} (one per line).')
        long = [v for v in values if len(v) > limit]
        if long:
            raise ValueError(f'{label.capitalize()} can be at most {limit} characters: "{long[0]}" has {len(long[0])}.')
        return values

    url = ad.get('final_url')
    if not isinstance(url, str) or not re.fullmatch(r'https?://[^\s/$.?#][^\s]{1,2040}', url.strip()):
        raise ValueError('Enter the final URL people land on, starting with https://.')
    match = ad.get('match_type') or 'BROAD'
    if match not in _MATCH_TYPES:
        raise ValueError('Choose broad, phrase or exact match.')
    cpc = ad.get('max_cpc')
    if type(cpc) is not int or not 1 <= cpc <= 100000:
        raise ValueError('Enter a whole-number max CPC bid of at least 1.')
    keywords = texts('keywords', 1, 200, 80, 'keywords')
    wordy = [k for k in keywords if len(k.split()) > 10]
    if wordy:
        raise ValueError(f'Keywords can have at most 10 words: "{wordy[0]}".')
    out = {'final_url': url.strip(), 'match_type': match, 'max_cpc': cpc, 'keywords': keywords,
           'headlines': texts('headlines', 3, 15, 30, 'headlines'),
           'descriptions': texts('descriptions', 2, 4, 90, 'descriptions')}
    name = ad.get('ad_group_name')
    if name is not None:
        if not isinstance(name, str) or len(name.strip()) > 120:
            raise ValueError('Ad group name can be at most 120 characters.')
        if name.strip():
            out['ad_group_name'] = name.strip()
    for path in ('path1', 'path2'):
        value = ad.get(path)
        if value is None or value == '':
            continue
        if not isinstance(value, str) or not re.fullmatch(r'[^\s/]{1,15}', value.strip()):
            raise ValueError('Display paths are single words of up to 15 characters, without spaces or slashes.')
        out[path] = value.strip()
    if out.get('path2') and not out.get('path1'):
        raise ValueError('Fill in the first display path before the second.')
    return out


def _plan_forecast_id(org, scope):
    forecast = _read_json(f'orgs/{org}/forecast/latest.json') or {}
    if not forecast.get('id'):
        raise ValueError('Approve a forecast before committing a campaign.')
    if not forecast.get('campaignPlanningReady'):
        raise ValueError('Run and approve a new forecast to enable campaign planning for its SKUs.')
    if any(line['sku'] not in (forecast.get('skus') or {}) for line in scope):
        raise ValueError('Each scope SKU must exist in the approved forecast.')
    return forecast['id']


def _save_plan(org, email, event):
    try:
        body = json.loads(event.get('body') or '{}')
        if not isinstance(body, dict):
            raise ValueError('Expected a campaign plan.')
        code = body.get('code')
        if not isinstance(code, str) or not re.fullmatch(r'[A-Z0-9][A-Z0-9_-]{0,39}', code):
            raise ValueError('Use a campaign code of up to 40 letters, digits, hyphens or underscores.')
        action = body.get('action')
        if action not in ('save', 'commit', 'withdraw'):
            raise ValueError('Unknown campaign action.')
        key = {'pk': f'ORG#{org}', 'sk': f'PLAN#{code}'}
        previous = table.get_item(Key=key, ConsistentRead=True).get('Item')
        version = body.get('version')
        if (previous is None and version is not None) or (previous is not None and (
                type(version) is not int or version != previous['version'])):
            return _resp(409, {'error': 'This campaign code already exists or the plan has changed. Reload and retry.'})
        if action == 'withdraw':
            if not previous or previous['status'] != 'committed':
                raise ValueError('Only a committed plan can be withdrawn.')
            plan = {**previous, 'status': 'withdrawn'}
        else:
            if previous and previous['status'] != 'draft':
                raise ValueError('Only a draft can be changed.')
            plan = {**key, 'code': code, **_plan_fields(org, body), 'status': 'draft'}
            ad = _ad_fields(body.get('ad'), action == 'commit' and plan['platform'] == 'google')
            if ad and plan['platform'] == 'google':
                plan['ad'] = ad
            if action == 'commit':
                if body.get('stock_unavailable_ack') is not True:
                    raise ValueError('Acknowledge that available stock and expected uplift could not be verified.')
                plan['forecast_id'] = _plan_forecast_id(org, plan['scope'])
                plan.update(status='committed', committed_at=_now(), stock_check='unavailable')
        plan.update(version=(version or 0) + 1, updated_at=_now(), updated_by=email)
        if previous:
            table.put_item(Item=plan, ConditionExpression=Attr('version').eq(version))
        else:
            table.put_item(Item=plan, ConditionExpression=Attr('pk').not_exists())
        return _resp(200 if previous else 201, _public_plan(plan))
    except ValueError as exc:
        return _resp(400, {'error': str(exc)})
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return _resp(409, {'error': 'This plan changed. Reload and retry.'})
        raise


def _google_ads_settings_key(org):
    return f'orgs/{org}/amplify/google_ads.json'


def _performance_response(org):
    """Performance page: every launched plan with Google's live status and
    results. Plans are listed even if Google can't be reached, with the
    reason, so the page never silently shows nothing."""
    items, query = [], {'KeyConditionExpression': Key('pk').eq(f'ORG#{org}') & Key('sk').begins_with('PLAN#')}
    while True:
        page = table.query(**query)
        items.extend(page.get('Items', []))
        if not page.get('LastEvaluatedKey'):
            break
        query['ExclusiveStartKey'] = page['LastEvaluatedKey']
    launched = [p for p in items if (p.get('launch') or {}).get('campaign_id')]
    cfg = _read_json(_google_ads_settings_key(org)) or {}
    live, error = {}, None
    if launched and cfg.get('customer_id'):
        try:
            live = google_ads.performance(secretsmanager, org, cfg, [p['launch']['campaign_id'] for p in launched])
        except google_ads.GoogleAdsError as exc:
            error = str(exc)
    rows = []
    for p in sorted(launched, key=lambda p: p['start_date']):
        l = p['launch']
        rows.append({'code': p['code'], 'name': p['name'], 'platform': p.get('platform'),
                     'start_date': p['start_date'], 'end_date': p['end_date'],
                     'plan_daily_budget': p['daily_budget_yen'], 'campaign_id': l['campaign_id'],
                     'url': l.get('url'), 'launched_at': l.get('launched_at'),
                     'google': live.get(str(l['campaign_id']))})
    pending = sum(1 for p in items if p.get('status') == 'committed' and p.get('platform') == 'google'
                  and not (p.get('launch') or {}).get('campaign_id'))
    return _resp(200, {'campaigns': rows, 'error': error, 'test_account': cfg.get('mode') == 'test',
                       'currency': cfg.get('currency'), 'committed_not_launched': pending,
                       'checked_at': _now()})


def _launch_plan(org, email, body):
    """Launch a committed Google plan into the org's Google Ads TEST
    account (see platform_clients/google_ads.py). One launch per plan: a
    'launching' claim is written first, under the plan's version, so a
    double click or a second tab can't create two campaigns. A failed
    launch records Google's error and can be retried."""
    code = body.get('code')
    if not isinstance(code, str) or not re.fullmatch(r'[A-Z0-9][A-Z0-9_-]{0,39}', code):
        return _resp(400, {'error': 'Unknown campaign code.'})
    key = {'pk': f'ORG#{org}', 'sk': f'PLAN#{code}'}
    plan = table.get_item(Key=key, ConsistentRead=True).get('Item')
    if not plan:
        return _resp(404, {'error': 'Campaign plan not found.'})
    if plan.get('status') != 'committed':
        return _resp(400, {'error': 'Commit the plan before launching it.'})
    if plan.get('platform') != 'google':
        return _resp(400, {'error': 'Only Google campaigns can be launched for now.'})
    if body.get('version') != plan.get('version'):
        return _resp(409, {'error': 'This plan changed. Reload and retry.'})
    if not (plan.get('ad') or {}).get('keywords'):
        return _resp(400, {'error': 'This plan has no ad group and ad. Withdraw it and commit a new plan that includes them.'})
    launch = plan.get('launch') or {}
    if launch.get('campaign_id'):
        return _resp(409, {'error': 'This plan is already on Google Ads.'})
    if launch.get('status') == 'launching':
        return _resp(409, {'error': 'A launch is already in progress for this plan.'})
    cfg = _read_json(_google_ads_settings_key(org))
    if not cfg or not cfg.get('customer_id') or not cfg.get('login_customer_id') or not cfg.get('client_id'):
        return _resp(400, {'error': 'No Google Ads test account is set up for this organization yet.'})

    version = plan['version']
    try:
        table.update_item(
            Key=key, UpdateExpression='SET #l = :l, #v = :nv',
            ConditionExpression='#v = :v',
            ExpressionAttributeNames={'#l': 'launch', '#v': 'version'},
            ExpressionAttributeValues={':l': {'status': 'launching', 'started_at': _now(), 'by': email},
                                       ':v': version, ':nv': version + 1})
    except ClientError as exc:
        if exc.response.get('Error', {}).get('Code') == 'ConditionalCheckFailedException':
            return _resp(409, {'error': 'This plan changed. Reload and retry.'})
        raise

    try:
        result = google_ads.launch(secretsmanager, org, cfg, plan)
        record = {**result, 'launched_at': _now(), 'by': email}
        status = 200
        out = {'launch': record}
    except google_ads.GoogleAdsError as exc:
        record = {'status': 'failed', 'error': str(exc), 'at': _now(), 'by': email}
        status, out = 502, {'error': str(exc)}
    except Exception as exc:  # noqa: BLE001 — never leave the plan stuck in 'launching'
        print(f'GOOGLE_LAUNCH_ERROR[{org}/{code}]: {exc!r}')
        record = {'status': 'failed', 'error': 'Launch failed unexpectedly. Try again.', 'at': _now(), 'by': email}
        status, out = 502, {'error': record['error']}
    table.update_item(Key=key, UpdateExpression='SET #l = :l, #v = :nv',
                      ExpressionAttributeNames={'#l': 'launch', '#v': 'version'},
                      ExpressionAttributeValues={':l': record, ':nv': version + 2})
    _write_audit(org, 'launch', email, 'plan', code, 'google',
                 before=None, after={'campaign_id': record.get('campaign_id'), 'status': record.get('status')},
                 result='success' if status == 200 else 'failure')
    return _resp(status, out)


def handler(event, context):
    # Self-invoked async job, not an API Gateway request at all (see
    # _invoke_shopify_catalog_sync_async) — the one path in this Lambda that
    # isn't bound by API Gateway's 30s integration timeout.
    if event.get('job') == 'shopify_catalog_sync':
        run_shopify_catalog_sync(event['org'])
        return {'ok': True}

    method = event.get('requestContext', {}).get('http', {}).get('method', 'GET')
    path   = event.get('requestContext', {}).get('http', {}).get('path', '')
    qs     = event.get('queryStringParameters') or {}
    if method == 'OPTIONS':
        return {'statusCode': 200, 'headers': CORS, 'body': ''}

    try:
        caller_email = _claims(event).get('email')
        org = _org_id(caller_email)

        if path == '/amplify-campaigns' and qs.get('view') == 'performance' and method == 'GET':
            return _performance_response(org)

        if path == '/amplify-campaigns' and qs.get('view') == 'plans':
            if method == 'GET':
                return _plans_response(org, caller_email)
            if method == 'POST':
                if not _is_admin(org, caller_email):
                    return _resp(403, {'error': 'Only an admin can change campaign plans.'})
                try:
                    body = json.loads(event.get('body') or '{}')
                except json.JSONDecodeError:
                    body = {}
                if isinstance(body, dict) and body.get('action') == 'launch':
                    return _launch_plan(org, caller_email, body)
                return _save_plan(org, caller_email, event)

        if method == 'GET' and path == '/amplify-campaigns':
            return list_campaigns(org)

        if method == 'POST' and path == '/amplify-campaigns':
            if not _is_admin(org, caller_email):
                return _resp(403, {'error': 'only an admin can create a campaign for this organization'})
            dry_run = (qs.get('dry_run') or '').lower() == 'true'
            return create_campaign(org, caller_email, event, dry_run=dry_run)

        if method == 'GET' and path == '/amplify-campaigns/audit':
            return list_audit(org)

        if method == 'GET' and path == '/amplify-campaigns/sku-labels':
            return get_sku_labels(org)

        if method == 'PUT' and path == '/amplify-campaigns/sku-labels':
            return put_sku_labels(org, caller_email, event)

        if method == 'GET' and path == '/amplify-campaigns/shopify-products':
            return get_shopify_products(org)

        if method == 'POST' and path == '/amplify-campaigns/shopify-products/sync':
            return trigger_shopify_catalog_sync(org)

        if method == 'GET' and path == '/amplify-campaigns/manual-catalog':
            return get_manual_catalog(org)

        if method == 'POST' and path == '/amplify-campaigns/manual-catalog':
            return create_manual_catalog_item(org, caller_email, event)

        m = re.match(r'^/amplify-campaigns/manual-catalog/([a-z0-9]+)$', path)
        if method == 'PATCH' and m:
            return update_manual_catalog_item(org, m.group(1), caller_email, event)
        if method == 'DELETE' and m:
            return delete_manual_catalog_item(org, m.group(1), caller_email)

        if method == 'GET' and path == '/amplify-campaigns/recommendations':
            return get_recommendations(org)

        m = re.match(r'^/amplify-campaigns/([a-z]+)/([^/]+)/performance$', path)
        if method == 'GET' and m:
            return get_campaign_performance(org, m.group(1), m.group(2))

        m = re.match(r'^/amplify-campaigns/([a-z]+)/([^/]+)/pause$', path)
        if method == 'POST' and m:
            if not _is_admin(org, caller_email):
                return _resp(403, {'error': 'only an admin can pause a campaign for this organization'})
            return _set_campaign_status(org, m.group(1), m.group(2), caller_email, 'paused')

        m = re.match(r'^/amplify-campaigns/([a-z]+)/([^/]+)/resume$', path)
        if method == 'POST' and m:
            if not _is_admin(org, caller_email):
                return _resp(403, {'error': 'only an admin can resume a campaign for this organization'})
            return _set_campaign_status(org, m.group(1), m.group(2), caller_email, 'active')

        m = re.match(r'^/amplify-campaigns/([a-z]+)/([^/]+)$', path)
        if method == 'GET' and m:
            return get_campaign(org, m.group(1), m.group(2))

        if method == 'PATCH' and m:
            if not _is_admin(org, caller_email):
                return _resp(403, {'error': 'only an admin can edit a campaign for this organization'})
            return update_campaign(org, m.group(1), m.group(2), caller_email, event)

        return _resp(404, {'error': f'no route for {method} {path}'})

    except Exception as exc:
        return _resp(500, {'error': str(exc)})
