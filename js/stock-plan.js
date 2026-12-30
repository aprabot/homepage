/* Inventory: units to order per SKU x site, from the forecast pipeline's stock plan.

   A scenario run with a stock file uploaded also runs stock_plan.py (pipeline.py
   --stock-file); scenario-runner saves its stock_plan.json with the website's SKU
   names, and scenarios-api serves it (?view=stock_plan, the approved run by default).
   This section follows the page's Forecast run and Service level controls
   (js/inventory-plan.js); 50/75/90% are the plan's own availability levels.
   Loaded after inventory-plan.js. */
(function () {
  'use strict';
  var API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/scenarios?view=stock_plan';
  var PAGE = 100, SOON_DAYS = 28;
  var box = document.getElementById('invSp');
  if (!box) return;
  var el = function (id) { return document.getElementById(id); };
  var plans = {};           // run ('plan' or scenario id) -> {state, data}
  var view = { filter: 'order', q: '', site: '', shown: PAGE };
  var lastRun = null;

  function node(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function parse(text) { var p = String(text).slice(0, 10).split('-'); return new Date(+p[0], p[1] - 1, +p[2]); }
  function short(d) { return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }
  function label(text) { return short(parse(text)); }
  function whole(n) { return Math.round(n).toLocaleString(); }
  function today() { var d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
  function addDays(text, n) { var d = parse(text); d.setDate(d.getDate() + n); return d; }

  function run() { var s = el('invPlanRun'); return s && s.value ? s.value : 'plan'; }
  function runName() { var s = el('invPlanRun'); return s && s.selectedIndex >= 0 ? s.options[s.selectedIndex].text : 'Committed plan'; }
  function level() {
    var b = el('invPlanLevel') && el('invPlanLevel').querySelector('button[aria-pressed="true"]');
    return b ? String(b.dataset.v).replace(/^P/, '') : '75';
  }
  function visible() { var p = box.closest('.dbody'); return !p || p.style.display !== 'none'; }

  function load(id) {
    if (plans[id]) return;
    plans[id] = { state: 'loading' };
    APRA_SESSION.fetch(API + (id === 'plan' ? '' : '&id=' + encodeURIComponent(id)))
      .then(function (r) { if (!r.ok) throw new Error(); return r.json(); })
      .then(function (d) {
        plans[id] = d.status === 'ok' && d.plan && Array.isArray(d.plan.items) ? { state: 'ready', data: d.plan }
          : { state: d.status === 'error' ? 'failed' : 'none', error: d.error };
      })
      .catch(function () { plans[id] = { state: 'failed' }; })
      .then(function () {
        window.APRA_STOCK_PLANS = plans;          // inventory-plan.js splits stock needed by warehouse with it
        document.dispatchEvent(new CustomEvent('apra:stock-plan', { detail: { run: id } }));
        render();
      });
  }

  function median(list) {
    if (!list.length) return null;
    var s = list.slice().sort(function (a, b) { return a - b; }), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function tile(id, value, note, tone) {
    var t = el(id);
    t.querySelector('b').textContent = value;
    t.querySelector('small').textContent = note;
    t.dataset.tone = tone || '';
  }

  // One row per SKU x site with what the table needs at the chosen level.
  function rows(plan, lv) {
    var soon = plan.days.length ? addDays(plan.days[0], SOON_DAYS - 1) : null;
    var doubtful = {};
    (plan.doubtful_sites || []).forEach(function (s) { doubtful[s] = true; });
    return plan.items.map(function (it) {
      var L = it.levels && it.levels[lv];
      return {
        sku: it.sku, site: it.site_code, onHand: it.on_hand, onOrder: it.on_order, lead: it.lead_time,
        source: it.lead_time_source, demand: it.daily_demand, sold: !!it.sold_before, out: it.stockout_date || null,
        soon: !!(it.stockout_date && soon && parse(it.stockout_date) <= soon),
        need: L && L.stock_needed && L.stock_needed.length ? L.stock_needed[0] : null,
        order: L ? L.to_order : null, orderDate: L ? L.order_date : null, orderUnits: L ? L.order_date_units : null,
        doubtful: !!doubtful[it.site_code]
      };
    });
  }

  function render() {
    if (!visible()) return;
    var id = run();
    if (id !== lastRun) { view.shown = PAGE; lastRun = id; }
    load(id);
    var p = plans[id];
    if (!p || p.state === 'loading') { box.hidden = true; return; }
    box.hidden = false;
    var sub = el('invSpSub'), warn = el('invSpWarn');
    var parts = box.querySelectorAll('.inv-sp-kpis, .inv-sp-bar, .table-wrap, .inv-plan-notes');
    if (p.state !== 'ready') {
      parts.forEach(function (n) { n.hidden = true; });
      el('invSpMore').hidden = true;
      warn.hidden = true;
      sub.textContent = p.state === 'failed' ? (p.error || 'The stock plan couldn’t be loaded.')
        : 'No stock plan for ' + (id === 'plan' ? 'the committed plan' : 'this run') + ' yet. Upload a stock file above, then run a scenario: it works out units to order for every SKU and site.';
      return;
    }
    parts.forEach(function (n) { n.hidden = false; });
    var plan = p.data, lv = level(), all = rows(plan, lv), first = plan.days[0], last = plan.days[plan.days.length - 1];
    sub.textContent = runName() + ' · stock counted on ' + label(plan.stock_counted_on) + ' · units to order on ' + label(first) +
      ' at ' + lv + '% availability · ' + all.length.toLocaleString() + ' SKU × site pairs';

    var notes = [];
    if (plan.doubtful_sites && plan.doubtful_sites.length)
      notes.push('Counted as empty but still selling, so left out of the totals: ' + plan.doubtful_sites.join(', ') + '. Check their stock count.');
    var age = Math.round((today() - parse(first)) / 864e5);
    if (age > 7) notes.push('This plan starts on ' + label(first) + ', the day after the stock count, ' + age + ' days ago. Upload a newer stock file and run a scenario to plan from today.');
    warn.textContent = notes.join(' ');
    warn.hidden = !notes.length;

    var trusted = all.filter(function (r) { return !r.doubtful; });
    var toOrder = trusted.filter(function (r) { return r.order > 0; });
    var sold = all.filter(function (r) { return r.sold; });
    var skipped = (plan.doubtful_sites || []).length;
    tile('invSpKpiUnits', whole(toOrder.reduce(function (a, r) { return a + r.order; }, 0)), 'on ' + label(first) + ' · ' + lv + '% availability' +
      (skipped ? ' · ' + skipped + ' doubtful site' + (skipped === 1 ? '' : 's') + ' left out' : ''), toOrder.length ? 'risk' : 'good');
    tile('invSpKpiPairs', toOrder.length.toLocaleString(), 'of ' + sold.length.toLocaleString() + ' that sold', '');
    var soon = trusted.filter(function (r) { return r.soon; });
    tile('invSpKpiOut', soon.length.toLocaleString(), 'by ' + short(addDays(first, SOON_DAYS - 1)) + ' without an order', soon.length ? 'risk' : '');
    var leads = all.map(function (r) { return r.lead; }).filter(Number.isFinite), own = all.filter(function (r) { return r.source === 'own'; }).length;
    var mid = median(leads);
    tile('invSpKpiLead', mid == null ? '—' : whole(mid) + ' days', all.length ? Math.round(100 * own / all.length) + '% from the SKU’s own deliveries' : '', '');

    // Filters
    var counts = { order: toOrder.length, soon: soon.length, all: all.length };
    var chips = el('invSpFilters');
    chips.replaceChildren.apply(chips, [['order', 'To order'], ['soon', 'Run out in 28 days'], ['all', 'All']].map(function (f) {
      var b = node('button', 'inv-chip', f[1] + ' ' + counts[f[0]].toLocaleString());
      b.type = 'button';
      b.setAttribute('aria-pressed', String(view.filter === f[0]));
      b.addEventListener('click', function () { view.filter = f[0]; view.shown = PAGE; render(); });
      return b;
    }));
    var sites = Array.from(new Set(all.map(function (r) { return r.site; }))).sort();
    var sel = el('invSpSite');
    if (sel.options.length !== sites.length + 1) {
      sel.replaceChildren.apply(sel, [new Option('All sites', '')].concat(sites.map(function (s) { return new Option(s, s); })));
    }
    if (!sites.includes(view.site)) view.site = '';
    sel.value = view.site;
    el('invSpNeedHead').textContent = 'Stock needed (' + lv + '%)';

    var q = view.q.trim().toUpperCase();
    var list = all.filter(function (r) {
      // Doubtful sites show under All only, as they are left out of the totals.
      return (view.filter === 'all' || (!r.doubtful && ((view.filter === 'order' && r.order > 0) || (view.filter === 'soon' && r.soon)))) &&
        (!view.site || r.site === view.site) && (!q || String(r.sku).toUpperCase().indexOf(q) >= 0);
    }).sort(function (a, b) {
      return (b.order || 0) - (a.order || 0) || (a.out || '9').localeCompare(b.out || '9') || String(a.sku).localeCompare(String(b.sku)) || String(a.site).localeCompare(String(b.site));
    });
    box.rowsShown = list;

    var SRC = { own: 'own deliveries', vendor: 'vendor median', all: 'all SKUs' };
    var now = today();
    var body = el('invSpRows');
    body.replaceChildren.apply(body, list.slice(0, view.shown).map(function (r) {
      var tr = node('tr');
      var lead = node('td', 'n', r.lead != null ? r.lead + ' d' : '—');
      if (r.source) lead.append(node('small', '', SRC[r.source] || r.source));
      var out = node('td', r.soon ? 'inv-late' : '', r.out ? label(r.out) : r.sold ? 'Not in plan' : '—');
      var by = node('td');
      if (r.orderDate) {
        by.textContent = label(r.orderDate);
        if (parse(r.orderDate) < now) by.className = 'inv-late';
        if (r.orderUnits && r.orderUnits !== r.order) by.append(node('small', '', whole(r.orderUnits) + ' units then'));
      } else by.append(node('span', 'inv-dim', r.sold ? 'Not needed' : 'No sales'));
      var site = node('td', '', r.site);
      if (r.doubtful) { site.append(node('small', '', 'count doubtful')); }
      tr.append(node('td', 'inv-sku', r.sku), site,
        node('td', 'n', r.onHand != null ? whole(r.onHand) : '—'), node('td', 'n', r.onOrder ? whole(r.onOrder) : '—'),
        lead, node('td', 'n', r.demand != null ? r.demand.toFixed(2) : '—'),
        node('td', 'n', r.need != null ? whole(r.need) : '—'), out,
        node('td', 'n inv-order', r.order > 0 ? whole(r.order) : '—'), by);
      return tr;
    }));
    if (!list.length) {
      var tr = node('tr'), td = node('td', 'inv-dim', 'Nothing matches.');
      td.colSpan = 10; tr.append(td); body.append(tr);
    }
    var more = el('invSpMore');
    more.hidden = list.length <= view.shown;
    more.textContent = 'Show more (' + (list.length - Math.min(view.shown, list.length)).toLocaleString() + ' left)';

    var ul = el('invSpNotes');
    ul.replaceChildren.apply(ul, [
      'From the forecast model’s stock plan for ' + runName() + ', run with your stock file. Dates ' + label(first) + ' to ' + label(last) + '.',
      'Lead time: average days between deliveries of the SKU in your receipts, at most ' + plan.lead_time_cap + ' days. A SKU with fewer than two deliveries gets its vendor’s median, else all SKUs’.',
      'Daily demand: half the demand model, half the average of the last 30 days of sales.',
      'Stock needed = daily demand × lead time ÷ 2 + safety stock. Order target = daily demand × lead time + safety stock.',
      'To order = order target − projected stock − units on the way. Safety stock is set for ' + lv + '% availability.',
      'Runs out: the first day projected stock can’t meet demand. Treat it as a rough guide.',
      'Items that never sold at a site have no forecast, so nothing is ordered for them.' + (plan.skus_left_out ? ' ' + plan.skus_left_out.toLocaleString() + ' SKU(s) in the stock file have no forecast and are left out.' : '')
    ].map(function (t) { return node('li', '', t); }));
  }

  function exportCsv() {
    var list = box.rowsShown || [];
    var q = function (v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    var lines = [['sku', 'site_code', 'on_hand', 'on_order', 'lead_time', 'lead_time_source', 'daily_demand', 'stock_needed', 'stockout_date', 'to_order', 'order_date', 'availability'].join(',')];
    list.forEach(function (r) {
      lines.push([r.sku, r.site, r.onHand, r.onOrder, r.lead, r.source, r.demand, r.need == null ? '' : Math.round(r.need), r.out, r.order, r.orderDate, level() + '%'].map(q).join(','));
    });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }));
    a.download = 'apra_units_to_order_' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  var timer = null;
  el('invSpSearch').addEventListener('input', function () {
    var v = this.value;
    clearTimeout(timer);
    timer = setTimeout(function () { view.q = v; view.shown = PAGE; render(); }, 150);
  });
  el('invSpSite').addEventListener('change', function () { view.site = this.value; view.shown = PAGE; render(); });
  el('invSpMore').addEventListener('click', function () { view.shown += PAGE * 2; render(); });
  el('invSpCsv').addEventListener('click', exportCsv);
  // Follow the page's own controls; they re-render after their own handlers.
  el('invPlanRun').addEventListener('change', function () { setTimeout(render, 0); });
  el('invPlanLevel').addEventListener('click', function () { setTimeout(render, 0); });
  document.addEventListener('apra:overview', function () { plans = {}; window.APRA_STOCK_PLANS = plans; setTimeout(render, 0); });
  document.querySelectorAll('.dnav li').forEach(function (li) {
    if (li.title === 'Inventory') li.addEventListener('click', function () { setTimeout(render, 0); });
  });
  try { if (localStorage.getItem('apra_dashboard_panel') === 'Inventory') setTimeout(render, 0); } catch (e) { /* storage off */ }
})();
