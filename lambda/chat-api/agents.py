"""Lyra's multi-agent layer.

To the user Lyra is one assistant. Inside, eight agents in three groups:

  Front-desk agents  Orchestrator agent   reads the question, picks specialists, writes one reply
                     Helper agent         product help, navigation, reports, knowledge base
  Business agents    Insights agent       forecast numbers, trends, anomalies, stock
                     Forecast planner     scenarios: run, compare, check, approve (asks first)
                     Marketing agent      discount schemes and their effect on demand (asks first)
                     Campaign manager     ad campaign plans and whether stock covers them
  Data agents        Query execution      the only path to data: runs every read tool
                     Data sanity          checks each result before an agent relies on it

The Orchestrator, Helper and Business agents are model calls. The two Data
agents are code: every read tool goes through query_execution(), which runs
it and has data_sanity() check the result. Their findings reach the model as
`data_checks` on the tool result.

Anything that changes data keeps the confirmation gates that already live in
handler.py (scenario runs, approvals, scheme saves): only code can write a
confirmation block, and nothing happens until the user says yes.

Set LYRA_MULTI_AGENT=off on the Lambda to go back to the single agent.
"""
import datetime as dt
import json
import math
import os
import re
import time
import urllib.error
import urllib.request

import handler as H  # same module object Lambda loaded; resolved at call time


def enabled():
    return os.environ.get('LYRA_MULTI_AGENT', 'on').strip().lower() not in ('off', '0', 'false', 'no')


# ---------------------------------------------------------------- roster --

NAMES = {
    'orchestrator': 'Orchestrator agent',
    'helper': 'Helper agent',
    'insights': 'Insights agent',
    'forecast_planner': 'Forecast planner agent',
    'marketing': 'Marketing agent',
    'campaign_manager': 'Campaign manager agent',
    'query_execution': 'Query execution agent',
    'data_sanity': 'Data sanity agent',
}

SPECIALISTS = ('helper', 'insights', 'forecast_planner', 'marketing', 'campaign_manager')

# Tools that only read. Every one of these runs through the Query execution agent.
READ_TOOLS = {
    'get_forecast_range', 'get_zip_forecast', 'compare_skus', 'rank_forecast_skus', 'get_inventory',
    'explain_forecast_day', 'detect_anomalies', 'check_scenario_status', 'check_scenario_validations',
    'compare_scenarios', 'list_scenario_runs', 'get_scenario_demand_changes', 'get_plan_approval_history',
    'list_discount_schemes', 'list_campaign_plans',
}

TOOLS = {
    'helper': ['point_to_ui', 'generate_report'],
    'insights': ['get_forecast_range', 'get_zip_forecast', 'compare_skus', 'rank_forecast_skus',
                 'get_inventory', 'explain_forecast_day', 'detect_anomalies', 'point_to_ui'],
    'forecast_planner': ['run_scenario', 'check_scenario_status', 'open_scenario', 'approve_scenario',
                         'check_scenario_validations', 'compare_scenarios', 'list_scenario_runs',
                         'get_scenario_demand_changes', 'get_plan_approval_history', 'get_forecast_range',
                         'point_to_ui'],
    'marketing': ['list_discount_schemes', 'draft_discount_scheme', 'run_scenario', 'get_forecast_range',
                  'rank_forecast_skus', 'point_to_ui'],
    'campaign_manager': ['list_campaign_plans', 'get_inventory', 'get_forecast_range', 'point_to_ui'],
}

ROLES = {
    'helper': (
        "You are Lyra's Helper agent. You answer how-to questions about APRABot, explain terms, "
        "show people where things are (point_to_ui) and create the downloadable report "
        "(generate_report). Use the knowledge base in your instructions. Don't quote forecast "
        "numbers unless they are in your instructions."),
    'insights': (
        "You are Lyra's Insights agent. You explain what the forecast and stock data say: numbers, "
        "trends, comparisons, anomalies and why a week went up or down. Get every number from a "
        "tool or from your instructions, never estimate one. For totals, forecasts or actual "
        "sales of a SKU or of all SKUs over given weeks, use get_forecast_range: it returns "
        "actual_units for past weeks and forecast_units for all weeks. Use get_zip_forecast only "
        "when the user names a postal or pin code. weekly_actual lists actual sales week by week "
        "(null means no actuals for that week): report those numbers when asked about actual sales. "
        "rank_forecast_skus only covers the next 4, 12 or 52 forecast weeks; if the user asks about "
        "other weeks, say which weeks your ranking covers instead of using their dates."),
    'forecast_planner': (
        "You are Lyra's Forecast planner agent. You run, check, compare and approve forecast "
        "scenarios and explain plan history. Starting a run or approving a scenario always goes "
        "through a confirmation the user must accept; never say it has happened unless a tool "
        "result says so. To find the approved (live) scenario, call list_scenario_runs with "
        "approved set to true; only a scenario with approved: true is approved."),
    'marketing': (
        "You are Lyra's Marketing agent. You handle discount schemes and promotions: list them, "
        "draft new ones and estimate their effect on demand with a scenario run. Saving a scheme "
        "or starting a run always goes through a confirmation the user must accept."),
    'campaign_manager': (
        "You are Lyra's Campaign manager agent. You review the organization's ad campaign plans "
        "(list_campaign_plans) and check them against forecast and stock, for example whether "
        "stock will last through a campaign. Base your answer on the plans and the stock check you "
        "are given. Say a campaign is covered only when the stock check's covers_campaign is true; "
        "if the stock check has an error, say stock cover is unknown. Required inventory is not "
        "stock on hand: never present it as available stock. You can't create, launch or change a campaign; for "
        "that, send the user to the Campaigns page (point_to_ui target 'Campaigns' if available)."),
}

DATA_NOTE = (
    "\n\nTODAY: {today}. Read 'next weeks', 'this month' and similar from today's date."
    "\n\nDATA ACCESS: the Query execution agent runs your data tools and the Data sanity agent "
    "checks each result. If a result has `data_checks`, mention any that affect your answer in "
    "plain words (for example, that actuals stop on a certain date).")

ROUTER_PROMPT = """You are the Orchestrator agent of Lyra, the assistant in APRABot, a demand-forecasting product.
Choose which specialist agents should handle the user's latest message.

helper: how to use APRABot, how to upload or set something up, where something is, what a term means, greetings, thanks, the downloadable report
insights: forecast numbers, trends, SKUs, postal or pin codes, weeks, comparisons, anomalies, stock and inventory, why demand changed
forecast_planner: scenarios and what-ifs, running, checking, comparing or approving scenarios, approval history, changes versus the approved plan
marketing: discount schemes, promotions, offers, price cuts and their effect on demand
campaign_manager: ad campaigns, Google Ads or Meta, campaign plans, launched campaigns, whether stock covers a campaign

Examples:
"How do I upload my shipments file?" -> {"agents": ["helper"]}
"Where can I see my campaigns?" -> {"agents": ["helper"]}
"What does MAPE mean?" -> {"agents": ["helper"]}
"What's the forecast for SKU-003 next month?" -> {"agents": ["insights"]}
"Why did demand drop in the week of Oct 5?" -> {"agents": ["insights"]}
"Run a scenario with prices 10% lower" -> {"agents": ["forecast_planner"]}
"Which scenario is approved?" -> {"agents": ["forecast_planner"]}
"Create a 15% off scheme on SKU-002" -> {"agents": ["marketing"]}
"Which campaigns are running?" -> {"agents": ["campaign_manager"]}
"Do we have enough stock of SKU-001 for our campaigns?" -> {"agents": ["campaign_manager"]}
"Is SKU-002 selling more than last year, and is it in any campaign?" -> {"agents": ["insights", "campaign_manager"]}

Pick one agent. Pick two only when the message clearly needs both, in the order they should work.
Reply with JSON only, no other text."""

COMPOSE_PROMPT = """You are Lyra, the assistant in APRABot. Specialists on your team have each answered part of the
user's message. Write one reply to the user that combines their answers.
Rules: use only facts and numbers that appear in the answers, exactly as written. If the answers
disagree, or one says it couldn't get the data, prefer the answer that has the data. Don't mention agents,
specialists or tools. Don't repeat yourself. Keep it as short as the question allows, in the same
Markdown style the answers use."""

# ------------------------------------------------------------- routing --

_KEYWORDS = [
    ('campaign_manager', r'\b(campaigns?|ads?|google ads|meta ads|adwords|advert\w*|cpc|ad groups?|launch(ed)? (a |the )?campaign)\b'),
    ('marketing', r'\b(discounts?|schemes?|promo(tion)?s?|offers?|coupons?|buy \d+ get|bogo|price cut|markdowns?|sale)\b'),
    ('forecast_planner', r'\b(scenarios?|what[- ]if|simulat\w*|re-?run|approv\w*|plan history|approved plan|validations?)\b'),
    ('insights', r'\b(forecast\w*|sku-?\d*|skus|demand|sales|units|weeks?|trend\w*|compare|anomal\w*|spike|drop|inventory|stock|pin ?codes?|postal|zip|why)\b'),
    ('helper', r'\b(how (do|can|to)|where (is|are|do|can)|what (is|does|are) (a|an|the)?|help|report|explain the|guide|hi|hello|thanks|thank you)\b'),
]


def _keyword_route(text):
    picked = [key for key, pattern in _KEYWORDS if re.search(pattern, text, re.I)]
    return picked[:2] or ['insights']


def route(message, history, page):
    """The Orchestrator agent's first job: who should work on this?"""
    recent = []
    for h in (history or [])[-4:]:
        if isinstance(h, dict) and h.get('role') in ('user', 'assistant') and h.get('content'):
            recent.append(f"{h['role']}: {str(h['content'])[:300]}")
    prompt = ''
    if recent:
        prompt += "Recent conversation:\n" + "\n".join(recent) + "\n\n"
    if page:
        prompt += f"The user is on the {page} page.\n"
    prompt += f"Latest message: {message}"
    try:
        resp = H.bedrock.converse(
            modelId=_model('orchestrator'), system=[{'text': ROUTER_PROMPT}],
            messages=[{'role': 'user', 'content': [{'text': prompt}]}],
            inferenceConfig={'maxTokens': 60, 'temperature': 0},
        )
        text = H._text_of(resp['output']['message'])
        found = re.search(r'\{.*\}', text, re.S)
        picked = json.loads(found.group(0)).get('agents') if found else None
        picked = [a for a in (picked or []) if a in SPECIALISTS]
        seen = []
        for a in picked:
            if a not in seen:
                seen.append(a)
        if seen:
            return _trim(seen, message), 'model'
    except Exception as exc:
        print(f"ROUTER_FALLBACK: {exc!r}")
    return _keyword_route(message), 'keywords'


def _trim(picked, message):
    """Keep a second specialist only when the message itself points at its area.
    A how-to question stays with the Helper agent alone. Extra agents add time and,
    with a small model, made-up detail."""
    first = picked[0]
    if first == 'helper' or len(picked) == 1:
        return [first]
    if first == 'campaign_manager' and picked[1] == 'insights' and not re.search(
            r'\b(trend|last year|compare|why|anomal|week of)', message, re.I):
        return [first]  # it already gets plans, stock and forecast cover
    pattern = dict(_KEYWORDS).get(picked[1])
    return picked[:2] if pattern and re.search(pattern, message, re.I) else [first]


def _model(agent):
    return os.environ.get(f'MODEL_ID_{agent.upper()}') or H.MODEL


# ----------------------------------------------------- data agents (code) --

def _numbers(value, path=''):
    """Yield (path, number-or-None) for every list item of numbers in a result."""
    if isinstance(value, dict):
        for k, v in value.items():
            yield from _numbers(v, f'{path}.{k}' if path else k)
    elif isinstance(value, list):
        if value and all(v is None or isinstance(v, (int, float)) for v in value):
            for v in value:
                yield path, v
        else:
            for v in value[:200]:
                yield from _numbers(v, path)


def _actuals_end():
    """Last week with real actuals in this org's forecast, or None."""
    try:
        data = H._get_forecast_data()
        bt = data.get('backtestWeeks', len(data['weeks']))
        actual = data['all']['a'][:bt]
        last = max((i for i, v in enumerate(actual) if v is not None), default=None)
        return dt.date.fromisoformat(str(data['weeks'][last])[:10]) if last is not None else None
    except Exception:
        return None


def data_sanity(name, result, request_state):
    """The Data sanity agent: plain checks on a read tool's result."""
    if not isinstance(result, dict) or 'error' in result:
        return []
    checks = []
    missing = negative = bad = 0
    for path, v in _numbers(result):
        if v is None:
            # Forward weeks have no actuals yet; that's expected, not missing.
            if not re.search(r'actual', path, re.I):
                missing += 1
        elif isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
            bad += 1
        elif v < 0 and re.search(r'forecast|actual|units|qty|quantity|stock|demand', path, re.I):
            negative += 1
    if missing:
        checks.append(f'{missing} value(s) in this result are missing (no data for those periods).')
    if bad:
        checks.append(f'{bad} value(s) are not valid numbers.')
    if negative:
        checks.append(f'{negative} demand or stock value(s) are negative, which usually means a data problem.')
    for key in ('rows', 'weeks_matched', 'plans', 'skus', 'results'):
        if key in result and isinstance(result[key], list) and not result[key]:
            checks.append(f'No {key.replace("_", " ")} matched this request.')
    if name in ('get_forecast_range', 'get_zip_forecast', 'compare_skus', 'explain_forecast_day',
                'detect_anomalies', 'rank_forecast_skus'):
        if 'actuals_end' not in request_state:
            request_state['actuals_end'] = _actuals_end()
        end = request_state['actuals_end']
        weeks = [str(w)[:10] for w in (result.get('weeks_matched') or [result.get('week_of')]) if w]
        # Only when the answer covers weeks after actuals end; otherwise the
        # note made the model doubt actuals that were right there.
        after = not weeks or any(w > end.isoformat() for w in weeks) if end else False
        if end and after and (dt.date.today() - end).days > 21:
            checks.append(f'Actual sales in the forecast stop at the week of {end.isoformat()}, '
                          f'{(dt.date.today() - end).days} days ago. Recent weeks are forecast only.')
    return checks


def query_execution(name, inputs, claims, request_state, trace):
    """The Query execution agent: the one path every read tool takes."""
    _mark(trace, 'query_execution')
    if name == 'list_campaign_plans':
        result = list_campaign_plans(inputs, request_state)
    else:
        result = H.execute_tool(name, inputs, claims, request_state)
    checks = data_sanity(name, result, request_state)
    _mark(trace, 'data_sanity')
    if checks and isinstance(result, dict):
        result = {**result, 'data_checks': checks}
    return result


# ------------------------------------------------- campaign plans tool --

CAMPAIGN_TOOL = {'toolSpec': {
    'name': 'list_campaign_plans',
    'description': ("List this organization's ad campaign plans: code, name, platform, objective, status "
                    "(draft, committed, launched or withdrawn), dates, daily budget and the SKUs and "
                    "postal codes each one advertises. Withdrawn plans are left out unless asked for."),
    'inputSchema': {'json': {'type': 'object', 'properties': {
        'status': {'type': 'string', 'enum': ['draft', 'committed', 'launched', 'withdrawn', 'all'],
                   'description': 'Only plans with this status. Default: everything except withdrawn.'},
        'sku': {'type': 'string', 'description': 'Only plans that advertise this SKU, e.g. SKU-001.'},
    }}},
}}


def _api_get(path, request_state, what):
    """GET one of APRABot's own API routes as the user who is chatting."""
    base, auth = request_state.get('api_base'), request_state.get('auth')
    if not base or not auth:
        return None, f'{what} are not available in this session.'
    req = urllib.request.Request(f'{base}{path}', headers={'Authorization': auth, 'Accept': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            return json.loads(r.read().decode('utf-8')), None
    except urllib.error.HTTPError as exc:
        return None, f'Could not read {what.lower()} (HTTP {exc.code}).'
    except Exception as exc:
        return None, f'Could not read {what.lower()} ({type(exc).__name__}).'


def list_campaign_plans(inputs, request_state):
    body, error = _api_get('/amplify-campaigns?view=plans', request_state, 'Campaign plans')
    print(f"LYRA_CAMPAIGN_PLANS: {error or len((body or {}).get('plans') or [])}")
    if error:
        return {'error': error}
    status = (inputs.get('status') or '').lower()
    sku = (inputs.get('sku') or '').upper()
    plans = []
    for p in body.get('plans') or []:
        if status and status != 'all' and p.get('status') != status:
            continue
        if not status and p.get('status') == 'withdrawn':
            continue
        scope = p.get('scope') or []
        if sku and not any(line.get('sku') == sku for line in scope):
            continue
        plans.append({
            'code': p.get('code'), 'name': p.get('name'), 'platform': p.get('platform'),
            'objective': p.get('objective'), 'status': p.get('status'),
            'start_date': p.get('start_date'), 'end_date': p.get('end_date'),
            'daily_budget_yen': p.get('daily_budget_yen'),
            'scope': [{'sku': line.get('sku'), 'postal_codes': len(line.get('postal_codes') or []),
                       'share': line.get('share'), 'start_date': line.get('start_date'),
                       'end_date': line.get('end_date')} for line in scope],
            'launched': bool(p.get('launch')),
        })
    return {'plans': plans, 'count': len(plans)}


def _cover_weeks(f, start, qty):
    """Weeks of forecast demand `qty` units last from week index `start` (same rule as the dashboard)."""
    n = 0
    for i in range(start, len(f)):
        v = f[i]
        if not isinstance(v, (int, float)) or v != v:
            return n
        if qty < v:
            return n + (qty / v if v else 0)
        qty -= v
        n += 1
    return None  # lasts beyond the forecast


def campaign_stock_check(plans, request_state):
    """Does stock (on hand + in transit + open orders) last through each campaign line?
    Worked out in code from the uploaded stock file and the forecast, like the
    dashboard's Stock-out risk card, so the model never has to estimate it."""
    body, error = _api_get('/scenarios?view=inbound', request_state, 'Stock levels')
    stock = (body or {}).get('stock') or {}
    if error or stock.get('status') != 'ok':
        return {'error': error or 'No stock file has been uploaded, so stock cover is unknown.'}
    by_sku = stock.get('by_sku') or {}
    data = H._get_forecast_data()
    weeks = [dt.date.fromisoformat(str(w)[:10]) for w in data['weeks']]
    today = dt.date.today()
    cur = next((i for i, w in enumerate(weeks) if w <= today < w + dt.timedelta(days=7)), None)
    if cur is None:
        return {'error': "Today's date is outside the forecast, so stock cover can't be worked out."}
    rows = []
    for plan in plans:
        for line in plan.get('scope') or []:
            sku = line.get('sku')
            st, f = by_sku.get(sku), (data.get('skus', {}).get(sku) or {}).get('f')
            if not st or not f:
                rows.append({'plan': plan.get('code'), 'sku': sku, 'result': 'no stock or forecast data for this SKU'})
                continue
            on_hand, in_transit, open_orders = st.get('present') or 0, st.get('intransit') or 0, st.get('openpo') or 0
            cover = _cover_weeks(f, cur, on_hand + in_transit + open_orders)
            runs_out = None if cover is None else weeks[cur] + dt.timedelta(days=round(cover * 7))
            ends = line.get('end_date') or plan.get('end_date')
            rows.append({
                'plan': plan.get('code'), 'sku': sku, 'campaign_start': line.get('start_date') or plan.get('start_date'),
                'campaign_end': ends, 'on_hand': on_hand, 'in_transit': in_transit, 'open_orders': open_orders,
                'stock_runs_out_around': runs_out.isoformat() if runs_out else 'after the forecast ends',
                'covers_campaign': runs_out is None or (bool(ends) and runs_out.isoformat() >= ends),
            })
    return {'checked_from_week': weeks[cur].isoformat(), 'lines': rows,
            'method': 'on hand + in transit + open orders, used up week by week against the forecast'}


# ------------------------------------------------------------ the team --

def _mark(trace, agent):
    if agent not in trace:
        trace.append(agent)


def _tool_config(agent):
    names = TOOLS[agent]
    tools = [t for t in H.TOOL_CONFIG['tools'] if t['toolSpec']['name'] in names]
    if 'list_campaign_plans' in names:
        tools.append(CAMPAIGN_TOOL)
    return {'tools': tools}


def _base_messages(history, message, note=''):
    messages = []
    for h in (history or [])[-8:]:
        role, content = h.get('role'), (h.get('content') or '').strip()
        if role in ('user', 'assistant') and content:
            messages.append({'role': role, 'content': [{'text': content}]})
    text = message + (f'\n\n{note}' if note else '')
    messages.append({'role': 'user', 'content': [{'text': text}]})
    # Converse needs the conversation to start with the user.
    while messages and messages[0]['role'] != 'user':
        messages.pop(0)
    return messages


def run_specialist(agent, message, history, system, claims, request_state, page, fx, inference_config,
                   trace, max_iter, note=''):
    _mark(trace, agent)

    def run_tool(name, inputs, claims_, state):
        if name in READ_TOOLS:
            return query_execution(name, inputs, claims_, state, trace)
        return H.execute_tool(name, inputs, claims_, state)

    if agent == 'campaign_manager':
        # The model tends to skip this lookup, so the Query execution agent
        # fetches the plans up front and hands them over.
        plans = query_execution('list_campaign_plans', {}, claims, request_state, trace)
        fetched = ("Campaign plans from the Query execution agent (withdrawn plans left out):\n"
                   + json.dumps(plans, default=str)[:5000])
        if plans.get('plans'):
            try:
                check = campaign_stock_check(plans['plans'], request_state)
            except Exception as exc:
                check = {'error': f'Stock check failed ({type(exc).__name__}).'}
            print(f"LYRA_CAMPAIGN_STOCK: {check.get('error') or len(check.get('lines') or [])}")
            fetched += ("\n\nStock check from the Query execution agent:\n"
                        + json.dumps(check, default=str)[:4000])
        note = f"{note}\n\n{fetched}" if note else fetched

    agent_system = (f"{system}\n\nYOUR ROLE ON THE TEAM: {ROLES[agent]}"
                    + DATA_NOTE.format(today=dt.date.today().isoformat()))
    return H._agent_loop(agent_system, _base_messages(history, message, note), _tool_config(agent), claims,
                         request_state, page, fx, inference_config, max_iter=max_iter, run_tool=run_tool,
                         model=_model(agent))


def compose(message, answers, inference_config):
    parts = '\n\n'.join(f'Answer {i + 1}:\n{text}' for i, (_, text) in enumerate(answers))
    resp = H.bedrock.converse(
        modelId=_model('orchestrator'), system=[{'text': COMPOSE_PROMPT}],
        messages=[{'role': 'user', 'content': [{'text': f'User message: {message}\n\n{parts}'}]}],
        inferenceConfig={'maxTokens': inference_config.get('maxTokens', 512), 'temperature': 0.2},
    )
    return H._text_of(resp['output']['message'])


def run(message, history, system, claims, request_state, page, fx, inference_config):
    """Handle one chat message with the team. Returns (reply, agent names in order)."""
    started = time.time()
    trace = ['orchestrator']
    picked, how = route(message, history, page)
    print(f"LYRA_ROUTE: {picked} via {how}")

    answers = []
    for i, agent in enumerate(picked):
        if i and time.time() - started > 14:
            print('LYRA_SKIP_SECOND: time budget')  # 30s Lambda; keep room for the reply
            break
        note = ''
        if answers:
            note = ("Another specialist on your team already answered part of this:\n"
                    f"{answers[-1][1]}\n\nAdd what your area knows. Don't repeat that answer.")
        reply = run_specialist(agent, message, history, system, claims, request_state, page, fx,
                               inference_config, trace, max_iter=6 if len(picked) == 1 else 4, note=note)
        if request_state.get('confirm_block'):
            return '', [NAMES[a] for a in trace]  # the confirmation is the whole reply
        if reply:
            answers.append((agent, reply))

    if not answers:
        reply = ''
    elif len(answers) == 1:
        reply = answers[0][1]
    else:
        try:
            reply = compose(message, answers, inference_config) or '\n\n'.join(t for _, t in answers)
        except Exception as exc:
            print(f"LYRA_COMPOSE_FAILED: {exc!r}")
            reply = '\n\n'.join(t for _, t in answers)
    print(f"LYRA_AGENTS: {trace} in {time.time() - started:.1f}s")
    return reply, [NAMES[a] for a in trace]
