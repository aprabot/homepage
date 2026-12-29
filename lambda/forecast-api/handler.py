import hashlib
import json
import boto3
import os

s3 = boto3.client('s3')
BUCKET = os.environ.get('BUCKET_NAME', 'aprabot-forecast-751835847089')
FORECAST_KEY   = os.environ.get('FORECAST_KEY', 'forecast/latest.json')
# Companion object scenario-runner writes alongside a scenario's own
# result.json (see lambda/scenario-runner/handler.py's
# compute_monthly_inventory()), copied to this key by approve_scenario()
# the same way result.json -> forecast/latest.json already works. Served
# from this same Lambda/route via ?type=inventory rather than a new API
# Gateway route — GET /forecast already exists and query strings reach a
# Lambda proxy integration regardless of the route's own path pattern, so
# this needed no infra change, just this handler reading the query param.
INVENTORY_KEY = os.environ.get('FORECAST_INVENTORY_KEY', 'forecast/latest_inventory.json')

# ---- organization scoping ---------------------------------------------
# Every org-aware Lambda (this one, insights-api, scenarios-api, chat-api)
# carries its own copy of this — these are small, independently zip-deployed
# functions with no shared layer, matching how this repo already does it.
# A corporate email domain IS the org id (any @sagarorg.com user lands in
# org "sagarorg.com" automatically, no setup). Free webmail domains CANNOT
# be used directly as an org id — two strangers who both happen to use
# Gmail must never land in the same org just because they share a mail
# provider. _INTERNAL_EMAILS is the one explicit exception: APRABot's own
# team currently signs in with personal Gmail addresses with no domain to
# group them by, so they're named here instead and share "aprabot-internal".
# Anyone else on a free-webmail domain not in that list gets a private,
# single-person org (safe default — isolated, never silently merged).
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


# Optional per-org settings, set by APRABot staff: orgs/<org>/forecast/org.json
# with {"name": "Acme", "test": false, "ads": false} (ads: show the Ads menu). Lives under forecast/ because
# this Lambda's role can already read there.
ORG_INFO_KEY = 'forecast/org.json'
# Optional product details for the Forecasts table: {"skus": {code: {"category": str, "channels": [str]}}}
PRODUCTS_KEY = 'forecast/products.json'
_TEST_ORGS = {'aprabot-internal'}


def _org_info(org_id):
    """(display name, is_test, shows Ads) for the dashboard."""
    info = {}
    try:
        obj = s3.get_object(Bucket=BUCKET, Key=f'orgs/{org_id}/{ORG_INFO_KEY}')
        info = json.loads(obj['Body'].read().decode('utf-8'))
    except Exception:
        pass  # no label file: fall back to the name made from the org id
    name = str(info.get('name') or '').strip() or _org_display_name(org_id)
    return name, bool(info.get('test', org_id in _TEST_ORGS)), info.get('ads') is not False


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


def _products(org_id, skus):
    """Category and sales channels of the plan's SKUs, when the organization has a product file."""
    try:
        obj = s3.get_object(Bucket=BUCKET, Key=f'orgs/{org_id}/{PRODUCTS_KEY}')
        listed = json.loads(obj['Body'].read().decode('utf-8')).get('skus') or {}
    except Exception:
        return None
    out = {}
    for code in skus:
        item = listed.get(code)
        if not isinstance(item, dict):
            continue
        category = str(item.get('category') or '').strip()[:80]
        channels = [str(c).strip()[:80] for c in (item.get('channels') or []) if str(c).strip()][:10]
        if category or channels:
            out[code] = {'category': category, 'channels': channels}
    return out or None


def _org_display_name(org_id):
    """Human-friendly label for the account dropdown — never the raw org
    id (a bare hash for a personal single-user org would look broken, and
    a bare domain string is a worse first impression than a title-cased
    one). Returns None for a personal/single-user org — there's no
    meaningful "org" to label there, so the frontend just omits the line."""
    if org_id == 'aprabot-internal':
        return 'Test Organization'
    if org_id.startswith('user-'):
        return None
    # A real corporate domain — e.g. "sagarorg.com" -> "Sagarorg",
    # "my-company.com" -> "My Company". Just drops the last label (the
    # TLD) and title-cases what's left; a compound TLD like ".co.in"
    # isn't special-cased, so it'd leave a trailing "Co" — acceptable for
    # a cosmetic label, not worth a TLD list for this.
    labels = org_id.split('.')[:-1] or [org_id]
    return ' '.join(w.capitalize() for label in labels for w in label.split('-'))


def _claims(event):
    try:
        return event['requestContext']['authorizer']['jwt']['claims']
    except (KeyError, TypeError):
        return {}


CORS = {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
}

def handler(event, context):
    method = (event.get('requestContext') or {}).get('http', {}).get('method', 'GET')
    if method == 'OPTIONS':
        return {'statusCode': 200, 'headers': CORS, 'body': ''}

    org = _org_id(_claims(event).get('email'))
    qs = event.get('queryStringParameters') or {}
    is_inventory = (qs.get('type') == 'inventory')
    key = f'orgs/{org}/' + (INVENTORY_KEY if is_inventory else FORECAST_KEY)

    try:
        obj  = s3.get_object(Bucket=BUCKET, Key=key)
        body = obj['Body'].read().decode('utf-8')
        if not is_inventory:
            # Request-scoped — added to the response only, never persisted
            # back to S3 (same pattern as scenarios-api's get_result()
            # adding inputDownload). Lets the dashboard show which org the
            # signed-in user is in without a dedicated endpoint, piggybacked
            # on the one request every page already makes on load.
            data = json.loads(body)
            data['org'] = org
            _total_wape(data)
            data['org_name'], data['org_test'], data['org_ads'] = _org_info(org)
            products = _products(org, data.get('skus') or {})
            if products:
                data['products'] = products
            body = json.dumps(data)
        return {
            'statusCode': 200,
            # Was max-age=3600 — meant an approved scenario could take up to
            # an hour to show up for anyone whose browser had already cached
            # a GET /forecast response, regardless of the dashboard's own
            # 5-minute localStorage cache being cleared on approval. 60s
            # still meaningfully cuts down on repeat requests without that
            # long a stale window.
            'headers': {**CORS, 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60'},
            'body': body,
        }
    except Exception as e:
        # A GetObject on a key that doesn't exist yet returns AccessDenied
        # (error code AccessDenied/403), not NoSuchKey, when this role lacks
        # s3:ListBucket on the bucket — S3 masks "not found" as "denied"
        # rather than leak object existence to a caller who can't list.
        # Confirmed live 2026-09-26 hitting ?type=inventory before any
        # scenario had ever written forecast/latest_inventory.json — same
        # gotcha already documented in lambda/chat-api/README.md's
        # Knowledge Base section. Treat that (or a genuine NoSuchKey) as
        # "not found", every other error as a real failure.
        code = getattr(e, 'response', {}).get('Error', {}).get('Code') if hasattr(e, 'response') else None
        not_found = code in ('NoSuchKey', 'AccessDenied', '403')

        if is_inventory and not_found:
            # A real, expected state — not every approved scenario has
            # inventory data yet (older scenarios predate this feature, or
            # its best-effort computation failed on that run). Distinct
            # 404 so the dashboard can show a clean "not available for the
            # current approved forecast yet" message instead of an error.
            return {'statusCode': 404, 'headers': {**CORS, 'Content-Type': 'application/json'},
                    'body': json.dumps({'error': 'no inventory data for the current approved forecast yet'})}
        if not_found:
            # Same "not found" gotcha, hit on the base forecast too — and a
            # now-common real state since org-scoping landed: a brand new
            # organization that's signed in but hasn't approved its first
            # scenario yet has genuinely nothing at this key. Clean 404 so
            # the dashboard can show a "no forecast yet — run and approve a
            # scenario to get started" empty state instead of an error.
            name, test, ads = _org_info(org)
            return {'statusCode': 404, 'headers': {**CORS, 'Content-Type': 'application/json'},
                    'body': json.dumps({'error': 'no approved forecast yet for this organization',
                                        'org': org, 'org_name': name, 'org_test': test,
                                        'org_ads': ads})}
        return {
            'statusCode': 500,
            'headers': CORS,
            'body': json.dumps({'error': str(e)}),
        }
