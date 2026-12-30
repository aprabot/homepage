/* Inventory: stock needed at the points in time the person picks.

   For a forecast run (the committed plan or a scenario) and each SKU:
     projected(t) = stock on hand + arrivals up to t - P50 demand up to t
     required(t)  = demand at the chosen service level over [t, t + cover)
     shortfall(t) = max(0, required - projected); order by = t - lead time
   Status: green when projected covers required, amber when it covers P50
   demand over the cover window, red otherwise.

   Only what the data supports: the forecast is weekly, so a day is a
   seventh of its week; P75 and P90 come from each SKU's own backtest errors;
   stock with no arrival date is shown arriving one lead time after the
   stock date, or left out. Anything assumed is said on the page.
   Loaded after main.js and scenario-forecast.js. */
(function () {
  'use strict';
  var API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/scenarios';
  var INVENTORY = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/forecast?type=inventory';
  var DAY = 864e5, REVIEW_DAYS = 7, MIN_WEEKS = 8;
  var box = document.getElementById('invPlan');
  if (!box) return;
  var el = function (id) { return document.getElementById(id); };

  // What people see for a service level: 'P75' is shown as '75%'.
  function pct(v) { return String(v).replace(/^P/, '') + '%'; }
  var state = { run: 'plan', points: null, level: 'P75', lead: null, review: REVIEW_DAYS, undated: true, filter: 'all', view: 'sku', whOpen: {}, whAll: {} };
  var inputs = null;   // {stock, inbound, params} once read
  var runs = [];       // completed scenarios
  var results = {};    // scenario id -> {state, result}
  var reading = false;
  var forecastState = null; // from Overview's event: true loaded, false failed, null not yet

  // ---------- dates ----------
  function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function parse(text) { var p = String(text).slice(0, 10).split('-'); return new Date(+p[0], p[1] - 1, +p[2]); }
  function add(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function days(a, b) { return Math.round((parse(iso(b)) - parse(iso(a))) / DAY); }
  function today() { return parse(iso(new Date())); }
  function label(d) { return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }
  function whole(n) { return Math.round(n).toLocaleString(); }

  // The default dates: the next 3 Mondays. The person adds or removes dates as chips.
  function presetPoints(kind) {
    var t = today(), out = [], m = add(t, ((8 - t.getDay()) % 7) || 7);
    for (var i = 0; i < (kind === 'mondays3' ? 3 : 0); i++) out.push(add(m, 7 * i));
    return out.map(iso);
  }
  function chosenPoints() { return state.points || presetPoints('mondays3'); }

  // ---------- data ----------
  function plan() { return window.DATA && window.DATA.id ? window.DATA : null; }

  function chosen() {
    var base = plan();
    if (state.run === 'plan' || !base) return base ? { d: base, pair: null, name: 'Committed plan' } : null;
    var r = results[state.run];
    if (!r || r.state !== 'ready') return null;
    return { d: r.result, pair: scenarioForecast.pair(r.result, base), name: (runs.find(function (x) { return x.id === state.run; }) || {}).label || 'Scenario' };
  }

  function loadRun(id) {
    if (results[id]) return;
    results[id] = { state: 'loading' };
    APRA_SESSION.fetch(API + '/' + encodeURIComponent(id) + '/result')
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(function (d) { results[id] = Array.isArray(d.weeks) && d.skus ? { state: 'ready', result: d } : { state: 'failed' }; })
      .catch(function () { results[id] = { state: 'failed' }; })
      .then(render);
  }

  function read() {
    if (reading) return;
    reading = true;
    var get = function (url) { return APRA_SESSION.fetch(url).then(function (r) { if (!r.ok) throw new Error(); return r.json(); }); };
    Promise.allSettled([get(API + '?view=inbound'), get(INVENTORY)]).then(function (all) {
      reading = false;
      var a = all[0].status === 'fulfilled' ? all[0].value : {}, b = all[1].status === 'fulfilled' ? all[1].value : {};
      inputs = { stock: a.stock || null, inbound: a.inbound || null, params: (b && b.params) || {} };
      render();
    });
  }
  window.invPlanRefresh = function () { inputs = null; read(); };

  // ---------- engine ----------
  // Spread over days: a week's forecast is shared evenly across its 7 days.
  function daily(d, values) {
    var start = parse(d.weeks[0]).getTime();
    return function (day) {
      var w = Math.floor(Math.round((day.getTime() - start) / DAY) / 7); // days are local midnights; round over DST
      return w >= 0 && w < d.weeks.length && Number.isFinite(values[w]) ? values[w] / 7 : null;
    };
  }

  function quantile(sorted, p) {
    if (!sorted.length) return null;
    var at = (sorted.length - 1) * p, lo = Math.floor(at), hi = Math.ceil(at);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
  }

  // P75 and P90 as a multiple of the forecast, from how actual sales ran
  // against it in the backtest: the SKU's own weeks, or all SKUs' when it
  // has too few.
  function uplifts(d) {
    var edge = d.backtestWeeks == null ? d.weeks.length : d.backtestWeeks, pooled = [], own = {};
    Object.keys(d.skus).forEach(function (sku) {
      var item = d.skus[sku], list = [];
      for (var i = 0; i < edge; i++) if (Number.isFinite(item.a[i]) && item.f[i] > 0) list.push(item.a[i] / item.f[i]);
      own[sku] = list.sort(function (x, y) { return x - y; });
      pooled = pooled.concat(list);
    });
    pooled.sort(function (x, y) { return x - y; });
    var factor = function (list) {
      var mid = quantile(list, 0.5);
      return mid > 0 ? { P50: 1, P75: Math.max(1, quantile(list, 0.75) / mid), P90: Math.max(1, quantile(list, 0.9) / mid), n: list.length } : null;
    };
    var all = factor(pooled), out = {};
    Object.keys(own).forEach(function (sku) {
      var mine = own[sku].length >= MIN_WEEKS ? factor(own[sku]) : null; // null too when its usual week sold nothing
      out[sku] = mine ? Object.assign(mine, { own: true }) : all ? Object.assign({}, all, { own: false }) : { P50: 1, P75: 1, P90: 1, own: false };
    });
    return out;
  }

  function stockFor(sku, pair) {
    var s = inputs && inputs.stock;
    if (!s || s.status !== 'ok') return null;
    var key = pair ? pair[sku] : sku;
    return key ? s.by_sku[key] || null : null;
  }

  function stockDate() {
    var s = inputs && inputs.stock;
    if (!s || s.status !== 'ok') return null;
    return s.as_of ? parse(s.as_of) : parse(iso(new Date(s.uploaded_at)));
  }

  function leadDays() {
    if (state.lead) return state.lead;
    var v = Number(inputs && inputs.params && inputs.params.leadTimeDays);
    return v > 0 ? Math.round(v) : 14;
  }

  // Each warehouse's share of a SKU's demand, from the stock plan's daily demand per
  // SKU x site (js/stock-plan.js loads it for the same forecast run). null without one.
  var shareCache = { data: null, map: null };
  function planReady() {
    var p = window.APRA_STOCK_PLANS && window.APRA_STOCK_PLANS[state.run];
    return !!(p && p.state === 'ready');
  }
  function siteShares(sku) {
    var p = window.APRA_STOCK_PLANS && window.APRA_STOCK_PLANS[state.run];
    if (!p || p.state !== 'ready') return null;
    if (shareCache.data !== p.data) {
      var map = {};
      p.data.items.forEach(function (it) {
        if (it.daily_demand > 0) (map[it.sku] || (map[it.sku] = {}))[it.site_code] = it.daily_demand;
      });
      shareCache = { data: p.data, map: map };
    }
    var m = shareCache.map[sku];
    if (!m) return null;
    var total = Object.keys(m).reduce(function (a, k) { return a + m[k]; }, 0), out = {};
    Object.keys(m).forEach(function (k) { out[k] = m[k] / total; });
    return out;
  }

  // Stock on each day from the stock date: arrivals in, demand × share out, never below zero.
  function stockLine(present, undated, from, arrive, last, demand, share) {
    var line = {}, level = present;
    for (var day = from; day <= last; day = add(day, 1)) {
      if (state.undated && undated && iso(day) === iso(arrive)) level += undated;
      line[iso(day)] = level;
      var used = demand(day);
      if (used == null) break;
      level = Math.max(0, level - used * share);
    }
    return line;
  }

  function evaluate(run) {
    var d = run.d, lead = leadDays(), cover = lead + state.review, up = uplifts(d), from = stockDate(), out = [];
    var points = chosenPoints().map(parse).filter(function (t) { return t >= today(); }).sort(function (a, b) { return a - b; });
    Object.keys(d.skus).sort().forEach(function (sku) {
      var item = d.skus[sku], demand = daily(d, item.f), u = up[sku] || { P50: 1, P75: 1, P90: 1 }, held = stockFor(sku, run.pair);
      var undated = held ? (held.intransit || 0) + (held.openpo || 0) : 0, arrive = from ? add(from, lead) : null;
      var sum = function (a, n, f) { var t = 0; for (var i = 0; i < n; i++) { var v = demand(add(a, i)); if (v == null) return null; t += v * f; } return t; };
      var line = null, last = points.length ? add(points[points.length - 1], cover) : from;
      if (held && held.present != null && from) line = stockLine(held.present, undated, from, arrive, last, demand, 1);
      // Per warehouse, when the stock plan says how the SKU's demand splits across sites.
      var shares = null;
      if (held && held.sites && held.sites.length && from && planReady()) {
        shares = siteShares(sku);
        if (!shares) { shares = {}; if (held.sites.length === 1) shares[held.sites[0].code] = 1; } // no demand split in the plan
      }
      var sites = shares ? held.sites.map(function (w) {
        var share = shares[w.code] || 0;
        return { code: w.code, share: share, line: stockLine(w.present || 0, (w.intransit || 0) + (w.openpo || 0), from, arrive, last, demand, share) };
      }) : null;
      points.forEach(function (t) {
        var need = sum(t, cover, u[state.level]), base = sum(t, cover, 1), proj = line && line[iso(t)] != null ? line[iso(t)] : null;
        var r = { sku: sku, point: iso(t), required: need, base: base, projected: proj, cover: cover, lead: lead, uplift: u, held: held, undated: undated, arrive: arrive };
        if (need == null) r.status = 'nodata';
        else if (proj == null) r.status = 'nostock';
        else {
          r.short = Math.max(0, need - proj);
          r.days = base > 0 ? proj / (base / cover) : null;
          r.status = proj >= need ? 'green' : proj >= base ? 'amber' : 'red';
          r.orderBy = add(t, -lead);
          r.late = r.short > 0 && r.orderBy < today();
          if (sites) r.sites = sites.map(function (w) {
            var wn = need * w.share, wp = w.line[iso(t)] != null ? w.line[iso(t)] : null;
            return { code: w.code, share: w.share, required: wn, projected: wp, short: wp == null ? null : Math.max(0, wn - wp) };
          });
        }
        out.push(r);
      });
    });
    return { rows: out, points: points, cover: cover, lead: lead, from: from, up: up };
  }

  // ---------- drawing ----------
  var STATUS = { green: 'Covered', amber: 'Short', red: 'Stockout risk', nostock: 'No stock data', nodata: 'Past the forecast' };
  function node(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function num(v) { return v == null ? '—' : whole(v); }

  // Warehouses holding a SKU, from the stock file (site_code / site_name).
  // Stock needed is split by each warehouse's share of the SKU's demand in the
  // stock plan; without a stock plan the warehouse rows show stock only.
  var openWh = {};
  function warehouses(g) { return (g && g.held && g.held.sites) || []; }
  function whName(w) { return w.name || w.code; }
  function whSummary(list) {
    return !list.length ? '' : list.length === 1 ? whName(list[0]) : list.length + ' warehouses';
  }
  function whCell(g) {
    var list = warehouses(g), td = node('td', 'inv-wh');
    if (!list.length) { td.append(node('span', 'inv-dim', '—')); return td; }
    if (list.length === 1) {
      td.append(node('span', 'inv-wh-name', whName(list[0])));
      if (list[0].name && list[0].code) td.append(node('small', 'inv-wh-code', list[0].code));
      return td;
    }
    var b = node('button', 'inv-wh-btn', list.length + ' warehouses');
    b.type = 'button';
    b.dataset.sku = g.sku;
    b.setAttribute('aria-expanded', String(!!openWh[g.sku]));
    b.title = list.map(whName).join(', ');
    td.append(b);
    return td;
  }
  // One warehouse's figures for a SKU across the dates: stock needed (the SKU's × the
  // warehouse's share of demand), shortfall against its own projected stock, units to
  // order and order-by. null when the run has no stock plan to split by.
  function whFigures(g, w, points) {
    var f = { cells: [], worst: 0, by: null, late: false, lateDays: 0, share: null, status: 'green', split: false };
    points.forEach(function (t) {
      var r = g.rows[iso(t)], x = r && r.sites && r.sites.find(function (s) { return s.code === w.code; });
      f.cells.push(x || null);
      if (!x) return;
      f.split = true;
      f.share = x.share;
      if (x.short > 0) {
        f.worst = Math.max(f.worst, x.short);
        var due = r.late ? today() : r.orderBy;
        if (!f.by || due < f.by) f.by = due;
        if (r.late) { f.late = true; f.lateDays = Math.max(f.lateDays, days(r.orderBy, today())); }
        var st = x.projected >= x.required / (r.uplift[state.level] || 1) ? 'amber' : 'red';
        if (f.status !== 'red') f.status = st;
      }
    });
    return f.split ? f : null;
  }

  function whNeedCell(w, t, x) {
    var td = node('td', 'inv-cell');
    if (!x) { td.append(node('span', 'inv-dim', '—')); return td; }
    td.title = whName(w) + ', ' + label(t) + ': stock needed ' + whole(x.required) + ', projected ' + whole(x.projected) + ' (' + Math.round(x.share * 100) + '% of the SKU’s demand)';
    td.append(node('span', 'inv-need', whole(x.required)));
    return td;
  }

  function whOrderCell(f, withShare) {
    var o = node('td');
    if (f.worst > 0) {
      if (f.late) { o.append(node('b', 'inv-late', 'Now')); if (f.lateDays) o.append(node('small', '', f.lateDays + 'd late')); }
      else o.append(node('span', '', label(f.by)));
    } else o.append(node('span', 'inv-dim', 'Not needed'));
    if (withShare && f.share != null) o.append(node('small', '', Math.round(f.share * 100) + '% of demand'));
    return o;
  }

  function whRows(g, span, points) {
    return warehouses(g).map(function (w) {
      var tr = node('tr', 'inv-wh-row');
      var name = node('td', 'inv-wh');
      name.append(node('span', 'inv-wh-name', whName(w)));
      if (w.name && w.code) name.append(node('small', 'inv-wh-code', w.code));
      tr.append(node('td', ''), name, node('td', 'n', w.present != null ? whole(w.present) : '—'));
      var f = whFigures(g, w, points);
      if (!f) {
        var more = [];
        if (w.intransit) more.push(whole(w.intransit) + ' in transit');
        if (w.openpo) more.push(whole(w.openpo) + ' on order');
        var rest = node('td', 'inv-wh-more', (more.length ? more.join(' · ') + ' · ' : '') + 'No stock plan for this run, so stock needed isn’t split by warehouse.');
        rest.colSpan = span;
        tr.append(rest);
        return tr;
      }
      points.forEach(function (t, i) { tr.append(whNeedCell(w, t, f.cells[i])); });
      tr.append(node('td', 'n inv-order', f.worst > 0 ? whole(f.worst) : '—'), whOrderCell(f, true));
      return tr;
    });
  }

  // By warehouse: one group per warehouse in the stock file, its SKUs under it.
  var WH_ROWS = 50, WH_OPEN = 3;
  function byWarehouse(res) {
    if (res.byWh) return res.byWh;
    var out = {};
    bySku(res).forEach(function (g) {
      warehouses(g).forEach(function (w) {
        var h = out[w.code] || (out[w.code] = { code: w.code, name: w.name || '', items: [], onHand: 0, need: res.points.map(function () { return 0; }), toOrder: 0, by: null, late: false, split: false });
        var f = whFigures(g, w, res.points);
        h.items.push({ g: g, w: w, f: f });
        h.onHand += w.present || 0;
        if (!f) return;
        h.split = true;
        f.cells.forEach(function (x, i) { if (x) h.need[i] += x.required || 0; });
        h.toOrder += Math.round(f.worst);
        if (f.worst > 0) { if (!h.by || f.by < h.by) h.by = f.by; h.late = h.late || f.late; }
      });
    });
    var units = function (it) { return it.f ? it.f.worst : 0; };
    var first = function (it) { return it.f && it.f.cells[0] ? it.f.cells[0].required : 0; };
    return res.byWh = Object.keys(out).map(function (k) {
      var h = out[k];
      h.items.sort(function (a, b) { return units(b) - units(a) || first(b) - first(a) || (a.g.sku < b.g.sku ? -1 : 1); });
      return h;
    }).sort(function (a, b) { return b.toOrder - a.toOrder || b.onHand - a.onHand || (a.code < b.code ? -1 : 1); });
  }

  // Per SKU: its rows by date, the most it falls short and when to order.
  function bySku(res) {
    if (res.bySku) return res.bySku;
    var out = {};
    res.rows.forEach(function (r) {
      var g = out[r.sku] || (out[r.sku] = { sku: r.sku, rows: {}, worst: 0, by: null, late: false, held: r.held, status: 'green' });
      g.rows[r.point] = r;
      if (r.short > 0) {
        g.worst = Math.max(g.worst, r.short);
        var due = r.late ? today() : r.orderBy;
        if (!g.by || due < g.by) g.by = due;
        g.late = g.late || r.late;
        if (r.late) g.lateDays = Math.max(g.lateDays || 0, days(r.orderBy, today()));
      }
      var rank = { red: 3, amber: 2, nostock: 1, nodata: 1, green: 0 };
      if (rank[r.status] > rank[g.status]) g.status = r.status;
    });
    // Biggest requirement first (at the first date), so the stock that matters is on top.
    var first = res.points.length ? iso(res.points[0]) : null;
    var need = function (g) { var r = first && g.rows[first]; return r && r.required != null ? r.required : -1; };
    return (res.bySku = Object.keys(out).map(function (k) { return out[k]; }).sort(function (a, b) { return need(b) - need(a) || (a.sku < b.sku ? -1 : 1); }));
  }

  function summary(res, run) {
    var groups = bySku(res), short = groups.filter(function (g) { return g.worst > 0; }), late = groups.filter(function (g) { return g.late; });
    var known = res.rows.some(function (r) { return r.projected != null; });
    var due = short.filter(function (g) { return !g.late; }).reduce(function (a, g) { return !a || g.by < a ? g.by : a; }, null);
    var tile = function (id, value, note, tone) {
      var t = el(id);
      t.querySelector('b').textContent = value;
      t.querySelector('small').textContent = note;
      t.dataset.tone = tone || '';
    };
    var units = short.reduce(function (a, g) { return a + Math.round(g.worst); }, 0);
    var p0 = res.points.length ? iso(res.points[0]) : null, needed = 0, any = false;
    res.rows.forEach(function (r) { if (r.point === p0 && r.required != null) { needed += r.required; any = true; } });
    tile('invKpiNeed', any ? whole(needed) : '—', any ? res.cover + ' days of demand from ' + label(res.points[0]) + ' · ' + pct(state.level) : p0 ? 'Past the forecast' : 'Pick a date', '');
    tile('invKpiShort', known ? String(short.length) : '—', known ? 'of ' + groups.length : 'Needs a stock file', short.length ? 'risk' : known ? 'good' : '');
    tile('invKpiUnits', known ? whole(units) : '—', known ? 'largest shortfall per SKU' : 'Needs a stock file', '');
    tile('invKpiLate', known ? String(late.length) : '—', known ? (late.length ? 'order today' : 'none') : 'Needs a stock file', late.length ? 'risk' : '');
    tile('invKpiNext', !known ? '—' : due ? label(due) : late.length ? 'Today' : 'None', !known ? 'Needs a stock file' : due ? 'order-by date' : late.length ? 'all due orders are late' : 'nothing to order', '');
    el('invPlanSum').textContent = !res.points.length ? 'Pick a date from today on.' : !known
      ? 'There is no stock file, so only stock needed is shown. Upload one above.' : '';
  }

  function orderCell(g) {
    var td = node('td');
    if (!(g.worst > 0)) { td.append(node('span', 'inv-dim', g.held ? 'Not needed' : '—')); return td; }
    if (g.late) { var now = node('b', 'inv-late', 'Now'); td.title = g.lateDays + ' day' + (g.lateDays === 1 ? '' : 's') + ' late'; td.append(now, node('small', '', g.lateDays + 'd late')); }
    else td.append(node('span', '', label(g.by)));
    return td;
  }

  function cell(r) {
    var td = node('td', 'inv-cell');
    if (!r) { td.textContent = '—'; return td; }
    td.title = label(parse(r.point)) + ': ' + STATUS[r.status] + (r.required != null ? ', stock needed ' + whole(r.required) : '') + (r.projected != null ? ', projected ' + whole(r.projected) : '');
    if (r.days != null) td.title += ', ' + r.days.toFixed(1) + ' days of cover';
    if (r.required == null) { td.append(node('span', 'inv-dim', 'Past forecast')); return td; }
    td.append(node('span', 'inv-need', whole(r.required)));
    return td;
  }

  function table(res) {
    var groups = bySku(res);
    var counts = { all: groups.length, short: 0, red: 0, ok: 0 };
    if (state.view === 'wh') { // per warehouse row
      counts = { all: 0, short: 0, red: 0, ok: 0 };
      byWarehouse(res).forEach(function (h) {
        h.items.forEach(function (it) {
          var st = it.f ? it.f.status : it.g.status;
          counts.all++;
          if (it.f ? it.f.worst > 0 : it.g.worst > 0) counts.short++;
          if (st === 'green') counts.ok++;
        });
      });
    } else groups.forEach(function (g) { if (g.worst > 0) counts.short++; if (g.status === 'red') counts.red++; if (g.status === 'green') counts.ok++; });
    var chips = el('invPlanFilters');
    chips.replaceChildren.apply(chips, [['all', 'All'], ['short', 'Short'], ['ok', 'Covered']].map(function (f) {
      var b = node('button', 'inv-chip', f[1] + ' ' + counts[f[0]].toLocaleString());
      b.type = 'button';
      b.setAttribute('aria-pressed', String(state.filter === f[0]));
      b.addEventListener('click', function () { state.filter = f[0]; render(); });
      return b;
    }));
    var keep = function (g) { return state.filter === 'all' || (state.filter === 'short' && g.worst > 0) || (state.filter === 'red' && g.status === 'red') || (state.filter === 'ok' && g.status === 'green'); };
    groups = groups.filter(keep);
    el('invPlanView').querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.v === state.view)); });
    var head = el('invPlanHead'), body = el('invPlanRows');
    var th = function (text, cls) { var c = node('th', cls || '', text); c.scope = 'col'; return c; };
    if (state.view === 'sku') {
      var hr = node('tr');
      hr.append(th('SKU'), th('Warehouse'), th('On hand', 'n'));
      res.points.forEach(function (t) { var c = th('', 'n'); c.append('Need ' + label(t)); c.title = 'Stock needed on ' + label(t) + ': forecast demand for the next ' + res.cover + ' days at ' + pct(state.level); hr.append(c); });
      hr.append(th('To order', 'n'), th('Order by'));
      head.replaceChildren(hr);
      body.replaceChildren.apply(body, [].concat.apply([], groups.map(function (g) {
        var tr = node('tr', 'inv-plan-row');
        tr.dataset.sku = g.sku;
        var name = node('td', 'inv-sku');
        var dot = node('span', 'inv-status', '');
        dot.dataset.s = g.status;
        dot.title = STATUS[g.status];
        var inner = node('span', 'inv-sku-in');
        inner.append(dot, g.sku);
        name.append(inner);
        tr.append(name, whCell(g), node('td', 'n', g.held && g.held.present != null ? whole(g.held.present) : '—'));
        res.points.forEach(function (t) { tr.append(cell(g.rows[iso(t)])); });
        tr.append(node('td', 'n inv-order', g.worst > 0 ? whole(g.worst) : '—'), orderCell(g));
        return [tr].concat(openWh[g.sku] && warehouses(g).length > 1 ? whRows(g, res.points.length + 2, res.points) : []);
      })));
    } else {
      var hw = node('tr');
      hw.append(th('Warehouse / SKU'), th('SKUs'), th('On hand', 'n'));
      res.points.forEach(function (t) { var c = th('', 'n'); c.append('Need ' + label(t)); hw.append(c); });
      hw.append(th('To order', 'n'), th('Order by'));
      head.replaceChildren(hw);
      var span = res.points.length + 5, list = [];
      var keepW = function (it) {
        if (state.filter === 'all') return true;
        var st = it.f ? it.f.status : it.g.status;
        return state.filter === 'short' ? (it.f ? it.f.worst > 0 : it.g.worst > 0) : st === 'green';
      };
      byWarehouse(res).forEach(function (h, gi) {
        var items = h.items.filter(keepW);
        if (!items.length) return;
        var open = state.whOpen[h.code] != null ? state.whOpen[h.code] : gi < WH_OPEN;
        var hr = node('tr', 'inv-whg-row');
        var name = node('td', 'inv-whg-name'), b = node('button', 'inv-wh-btn inv-whg-btn', h.name || h.code);
        b.type = 'button';
        b.dataset.wh = h.code;
        b.setAttribute('aria-expanded', String(open));
        name.append(b);
        if (h.name) name.append(node('small', 'inv-wh-code', h.code));
        hr.append(name, node('td', '', items.length.toLocaleString() + (items.length === h.items.length ? '' : ' of ' + h.items.length.toLocaleString())), node('td', 'n', whole(h.onHand)));
        if (h.split) {
          h.need.forEach(function (v) { var c = node('td', 'inv-cell'); c.append(node('span', 'inv-need', whole(v))); hr.append(c); });
          hr.append(node('td', 'n inv-order', h.toOrder ? whole(h.toOrder) : '—'));
          var o = node('td');
          o.append(h.toOrder ? (h.late ? node('b', 'inv-late', 'Now') : node('span', '', label(h.by))) : node('span', 'inv-dim', 'Not needed'));
          hr.append(o);
        } else {
          var note = node('td', 'inv-wh-more', 'Splitting stock needed by warehouse needs a stock plan for this run.');
          note.colSpan = res.points.length + 2;
          hr.append(note);
        }
        list.push(hr);
        if (!open) return;
        var shown = state.whAll[h.code] ? items : items.slice(0, WH_ROWS);
        shown.forEach(function (it) {
          var tr = node('tr', 'inv-plan-row inv-whg-sku');
          tr.dataset.sku = it.g.sku;
          var nm = node('td', 'inv-sku'), dot = node('span', 'inv-status', ''), inner = node('span', 'inv-sku-in');
          var st = it.f ? it.f.status : it.g.status;
          dot.dataset.s = st;
          dot.title = STATUS[st];
          inner.append(dot, it.g.sku);
          nm.append(inner);
          tr.append(nm, node('td', ''), node('td', 'n', it.w.present != null ? whole(it.w.present) : '—'));
          if (it.f) {
            res.points.forEach(function (t, i) { tr.append(whNeedCell(it.w, t, it.f.cells[i])); });
            tr.append(node('td', 'n inv-order', it.f.worst > 0 ? whole(it.f.worst) : '—'), whOrderCell(it.f, true));
          } else {
            var dash = node('td', 'inv-dim', '');
            dash.colSpan = res.points.length + 2;
            tr.append(dash);
          }
          list.push(tr);
        });
        if (shown.length < items.length) {
          var mr = node('tr', 'inv-whg-more'), mc = node('td'), mb = node('button', 'inv-chip inv-whg-all', 'Show all ' + items.length.toLocaleString());
          mb.type = 'button';
          mb.dataset.whAll = h.code;
          mc.colSpan = span;
          mc.append(mb);
          mr.append(mc);
          list.push(mr);
        }
      });
      body.replaceChildren.apply(body, list);
    }
    if (!body.children.length) {
      var tr = node('tr'), td = node('td', 'inv-dim', 'Nothing matches this filter.');
      td.colSpan = 20; tr.append(td); body.append(tr);
    }
  }

  function notes(res, run) {
    var list = [], s = inputs && inputs.stock, rec = inputs && inputs.inbound;
    list.push('Forecast: ' + run.name + ', weekly, shared evenly across each week’s days.');
    if (state.level !== 'P50') list.push(pct(state.level) + ' service level: forecast × how sales ran against it in the backtest, per SKU where it has ' + MIN_WEEKS + '+ weeks, otherwise all SKUs.');
    if (!s || s.status !== 'ok') list.push('No stock file, so only required stock is shown.');
    else {
      list.push('Stock: ' + (s.filename || 'stock file') + ', ' + (s.as_of ? 'as of ' + label(parse(s.as_of)) : 'no date in the file, so taken as the upload day, ' + label(res.from)) + '.');
      if (days(res.from, today()) > 7) list.push('The stock file is ' + days(res.from, today()) + ' days old, so these figures may be stale.');
      list.push(state.undated ? 'In transit and open orders have no dates, so they are shown arriving one lead time after the stock date.' : 'In transit and open orders are left out.');
    }
    if (!state.lead) list.push('Lead time: ' + res.lead + ' days, an assumption. Your receipts have no order dates and the SKU master has no lead time.');
    if (rec && rec.status === 'ok' && !rec.rows_future) list.push('Inbound receipts have no future dates, so no expected receipts are added.');
    list.push('Level: country. Site and region need a file mapping pincodes to sites.');
    var ul = el('invPlanNotes');
    ul.replaceChildren.apply(ul, list.map(function (t) { return node('li', '', t); }));
  }

  function controls(res) {
    var sel = el('invPlanRun'), base = plan();
    var opts = [['plan', 'Committed plan']].concat(runs.filter(function (r) { return !base || r.id !== base.id; }).map(function (r) { return [r.id, 'Scenario: ' + (r.label || 'Untitled')]; }));
    if (sel.options.length !== opts.length) sel.replaceChildren.apply(sel, opts.map(function (o) { return new Option(o[1], o[0]); }));
    sel.value = state.run;
    var chips = el('invPlanPoints');
    chips.hidden = !(res && res.points.length);
    chips.replaceChildren.apply(chips, (res ? res.points : []).map(function (t) {
      var b = node('button', 'inv-point', label(t) + ' ×');
      b.title = 'Remove ' + label(t);
      b.type = 'button';
      b.setAttribute('aria-label', 'Remove ' + label(t));
      b.addEventListener('click', function () {
        var left = chosenPoints().filter(function (x) { return x !== iso(t); });
        state.points = left.length ? left : null; // none left: back to the next 3 Mondays
        render();
      });
      return b;
    }));
    el('invPlanLevel').querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.v === state.level)); });
    el('invPlanAdd').min = iso(today());
    if (base && base.weeks && base.weeks.length) el('invPlanAdd').max = iso(add(parse(base.weeks[base.weeks.length - 1]), 6 - (leadDays() + state.review) + 1)); // last date whose cover window the forecast still spans
  }

  function render() {
    if (box.closest('.dbody') && box.closest('.dbody').style.display === 'none' && !inputs) return;
    var run = chosen();
    if (!inputs) { read(); }
    var status = el('invPlanState');
    if (!plan()) { status.textContent = forecastState === false ? 'Your forecast couldn’t be loaded.' : 'Loading the forecast…'; box.dataset.ready = ''; return; }
    if (state.run !== 'plan') loadRun(state.run);
    if (!inputs || !run) {
      status.textContent = state.run !== 'plan' && results[state.run] && results[state.run].state === 'failed' ? 'This scenario couldn’t be loaded.' : 'Reading stock and receipts…';
      controls(null);
      return;
    }
    status.textContent = '';
    box.dataset.ready = '1';
    // Re-work the figures only when what they depend on changed (not for a view or filter switch).
    var sp = window.APRA_STOCK_PLANS && window.APRA_STOCK_PLANS[state.run];
    var key = JSON.stringify([state.run, state.points, state.level, state.lead, state.review, state.undated, iso(today()), sp ? sp.state : null]);
    var res = box.res && box.resKey === key && box.resInputs === inputs && box.resData === run.d && box.resPlan === (sp && sp.data) ? box.res : evaluate(run);
    box.res = res;
    box.resKey = key; box.resInputs = inputs; box.resData = run.d; box.resPlan = sp && sp.data;
    controls(res);
    summary(res, run);
    table(res);
    notes(res, run);
  }

  function exportCsv() {
    var res = box.res;
    if (!res) return;
    var q = function (v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    if (state.view === 'wh') return download(whCsv(res, q), 'apra_stock_needed_by_warehouse_');
    var lines = [['point', 'level', 'sku', 'warehouses', 'service_level', 'required', 'projected', 'shortfall', 'cover_days', 'order_by', 'status'].join(',')];
    res.rows.forEach(function (r) {
      lines.push([r.point, 'country', r.sku, warehouses({ held: r.held }).map(whName).join('; '), pct(state.level), r.required == null ? '' : Math.round(r.required), r.projected == null ? '' : Math.round(r.projected),
        r.short == null ? '' : Math.round(r.short), r.days == null ? '' : r.days.toFixed(1), r.short > 0 ? (r.late ? iso(today()) : iso(r.orderBy)) : '', STATUS[r.status]].map(q).join(','));
    });
    download(lines, 'apra_stock_needed_');
  }

  function whCsv(res, q) {
    var lines = [['warehouse', 'sku', 'on_hand'].concat(res.points.map(function (t) { return 'need_' + iso(t); }), ['to_order', 'order_by']).join(',')];
    byWarehouse(res).forEach(function (h) {
      h.items.forEach(function (it) {
        var f = it.f;
        lines.push([h.name ? h.name + ' (' + h.code + ')' : h.code, it.g.sku, it.w.present].concat(
          res.points.map(function (t, i) { var x = f && f.cells[i]; return x ? Math.round(x.required) : ''; }),
          [f ? Math.round(f.worst) : '', f && f.worst > 0 ? iso(f.late ? today() : f.by) : '']).map(q).join(','));
      });
    });
    return lines;
  }

  function download(lines, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }));
    a.download = name + iso(today()) + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // A demo only: no procurement system is connected, so nothing is created or
  // sent. One draft per short SKU and warehouse (per SKU when the stock plan
  // doesn't split it), for its largest shortfall across the dates, as the table shows.
  var poOpener = null;
  function poLines(res) {
    var lines = [];
    bySku(res).filter(function (g) { return g.worst > 0; }).forEach(function (g) {
      var due = g.by, late = g.late, lateDays = g.lateDays || 0, sites = {};
      Object.keys(g.rows).forEach(function (k) {
        (g.rows[k].sites || []).forEach(function (w) { if (w.short > 0) sites[w.code] = Math.max(sites[w.code] || 0, w.short); });
      });
      var codes = Object.keys(sites).filter(function (c) { return Math.round(sites[c]) > 0; });
      if (codes.length) codes.forEach(function (c) {
        var w = warehouses(g).find(function (x) { return x.code === c; });
        lines.push({ sku: g.sku, wh: w ? whName(w) : c, units: Math.round(sites[c]), by: due, late: late, lateDays: lateDays });
      });
      else lines.push({ sku: g.sku, wh: whSummary(warehouses(g)) || '—', units: Math.round(g.worst), by: due, late: late, lateDays: lateDays });
    });
    return lines.sort(function (a, b) { return a.by - b.by || b.units - a.units || (a.sku < b.sku ? -1 : 1); });
  }
  function closePo() {
    var d = el('invPoDialog');
    if (!d) return;
    d.remove();
    document.removeEventListener('keydown', poKeys, true);
    if (poOpener) poOpener.focus();
  }
  function poKeys(e) {
    var d = el('invPoDialog');
    if (!d) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePo(); return; }
    if (e.key !== 'Tab') return;
    var f = Array.from(d.querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])'));
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  function draftPos() {
    var res = box.res;
    if (!res) return;
    closePo();
    poOpener = el('invPlanPo');
    var lines = poLines(res), units = lines.reduce(function (t, l) { return t + l.units; }, 0);
    var skus = new Set(lines.map(function (l) { return l.sku; })).size, late = lines.filter(function (l) { return l.late; }).length;
    var wrap = node('div', 'inv-po-backdrop');
    wrap.id = 'invPoDialog';
    var card = node('div', 'inv-po-card');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'invPoTitle');
    var head = node('div', 'inv-po-head'), title = node('h2', 'inv-po-title', 'PO drafts');
    title.id = 'invPoTitle';
    var x = node('button', 'inv-po-close');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    x.addEventListener('click', closePo);
    head.append(title, x);
    card.append(head);
    if (!lines.length) {
      var empty = node('div', 'inv-po-empty');
      empty.append(node('b', '', 'Nothing to order'), node('span', '', 'Stock covers what the forecast needs at these dates, so there are no drafts.'));
      card.append(empty);
    } else {
      var sum = node('p', 'inv-po-sum');
      var stat = function (v, t) { var s = node('span', 'inv-po-stat'); s.append(node('b', '', v), node('small', '', t)); return s; };
      sum.append(stat(lines.length.toLocaleString(), 'draft' + (lines.length === 1 ? '' : 's') + ' · ' + skus.toLocaleString() + ' SKU' + (skus === 1 ? '' : 's')),
        stat(whole(units), 'units'), stat(late ? 'Now' : label(lines[0].by), late ? late.toLocaleString() + ' late' : 'earliest order-by'));
      var scroll = node('div', 'inv-po-scroll'), t = node('table', 'inv-po-tbl'), th = node('thead'), hr = node('tr');
      ['SKU', 'Warehouse', 'Units', 'Order by'].forEach(function (h, i) { var c = node('th', i === 2 ? 'n' : '', h); c.scope = 'col'; hr.append(c); });
      th.append(hr);
      var tb = node('tbody');
      lines.forEach(function (l) {
        var tr = node('tr', l.late ? 'late' : '');
        var by = node('td');
        if (l.late) by.append(node('span', 'inv-po-late', 'Now'), node('small', 'inv-po-days', l.lateDays + 'd late'));
        else by.textContent = label(l.by);
        tr.append(node('td', 'sku', l.sku), node('td', 'wh', l.wh), node('td', 'n', whole(l.units)), by);
        tb.append(tr);
      });
      t.append(th, tb);
      scroll.append(t);
      card.append(sum, scroll);
    }
    var foot = node('div', 'inv-po-foot');
    foot.append(node('p', '', 'Nothing is created or sent: no procurement system is connected.'));
    var done = node('button', 'dbtn inv-po-done', 'Close');
    done.type = 'button';
    done.addEventListener('click', closePo);
    foot.append(done);
    card.append(foot);
    wrap.append(card);
    wrap.addEventListener('mousedown', function (e) { if (e.target === wrap) closePo(); });
    (document.getElementById('dashboard') || document.body).append(wrap);
    document.addEventListener('keydown', poKeys, true);
    x.focus();
  }

  // ---------- events ----------
  el('invPlanRun').addEventListener('change', function () { state.run = this.value; render(); });
  el('invPlanAddBtn').addEventListener('click', function () {
    var input = el('invPlanAdd');
    try { input.showPicker(); } catch (e) { input.style.pointerEvents = 'auto'; input.focus(); input.click(); }
  });
  el('invPlanAdd').addEventListener('change', function () {
    if (!this.value || parse(this.value) < today()) return;
    var list = chosenPoints().filter(function (x) { return x !== this.value; }, this);
    state.points = list.concat(this.value).sort().slice(-12);
    this.value = '';
    render();
  });
  el('invPlanLevel').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) { state.level = b.dataset.v; render(); } });
  el('invPlanRows').addEventListener('click', function (e) {
    var gb = e.target.closest('.inv-whg-btn');
    if (gb) { state.whOpen[gb.dataset.wh] = gb.getAttribute('aria-expanded') !== 'true'; render(); return; }
    var all = e.target.closest('.inv-whg-all');
    if (all) { state.whAll[all.dataset.whAll] = true; render(); return; }
    var wb = e.target.closest('.inv-wh-btn');
    if (wb) { openWh[wb.dataset.sku] = !openWh[wb.dataset.sku]; render(); }
  });
  el('invPlanView').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) { state.view = b.dataset.v; render(); } });
  el('invPlanCsv').addEventListener('click', exportCsv);
  el('invPlanPo').addEventListener('click', draftPos);
  document.addEventListener('apra:stock-plan', function () { if (inputs) render(); }); // warehouse split
  document.addEventListener('apra:scenarios-list', function (event) {
    runs = (event.detail || []).filter(function (r) { return r.status === 'completed' && !r.approved; })
      .sort(function (a, b) { return String(b.created_at || '').localeCompare(String(a.created_at || '')); });
    if (state.run !== 'plan' && !runs.some(function (r) { return r.id === state.run; })) state.run = 'plan';
    if (inputs) render();
  });
  document.addEventListener('apra:overview', function (event) { forecastState = event.detail.loaded; render(); }); // the forecast has loaded (or changed)
  document.querySelectorAll('.dnav li').forEach(function (li) {
    if (li.title === 'Inventory') li.addEventListener('click', function () { setTimeout(render, 0); });
  });
  if (localStorage && (function () { try { return localStorage.getItem('apra_dashboard_panel') === 'Inventory'; } catch (e) { return false; } })()) setTimeout(render, 0);
})();
