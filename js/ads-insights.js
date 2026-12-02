/* Ads insights: Campaign check-up and Stock-out risk, on the AI Insights
   Ads tab above Demand boost.

   Built only from data the app already has: the committed campaign plans,
   Google's live status for launched campaigns (?view=performance, the same
   read the Performance page uses), the approved forecast and the uploaded
   stock file. Stock "lasts" counts on hand + in transit + open orders
   against the forecast; open orders have no arrival date in the stock file,
   and future deliveries aren't known, so the page says so.
   Loaded after insights.js and demand-boost.js. */
(function () {
  'use strict';
  var API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/amplify-campaigns';
  var SAFE_WEEKS = 4;      // stock lasting fewer weeks than this is flagged
  var SOON_DAYS = 7;       // a paused campaign starting this soon is urgent
  var DAY = 86400000;
  var DB = window.APRA_DEMAND_BOOST;
  if (!DB || !DB.data) return;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function utc(text) { return new Date(String(text).slice(0, 10) + 'T00:00:00Z'); }
  function today() { var n = new Date(); return new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())); }
  function day(d, year) {
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: year ? 'numeric' : undefined, timeZone: 'UTC' });
  }
  function whole(n) { return Math.round(n).toLocaleString(); }
  function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
  function getJson(url) {
    return APRA_SESSION.fetch(url).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
  }
  function skuHead(sku) {
    if (typeof window.openSkuForecast !== 'function') return el('b', 'db-sku', sku);
    var b = el('button', 'db-sku ins-sku', sku);
    b.type = 'button';
    b.title = 'Open the ' + sku + ' forecast';
    b.onclick = function () { window.openSkuForecast(sku); };
    return b;
  }
  function goToCampaigns() {
    var li = document.querySelector('.dnav li[title="Campaigns"]');
    if (li) li.click();
  }

  // Committed plans, and Google's live status by campaign code (slow: it asks
  // Google; capped at 15s, after which the status saved at launch is used).
  function plans() {
    return getJson(API + '?view=plans').then(function (d) {
      return ((d && d.plans) || []).filter(function (p) { return p.status === 'committed'; });
    });
  }
  function googleStatus() {
    var ask = getJson(API + '?view=performance').then(function (d) {
      var by = {};
      ((d && d.campaigns) || []).forEach(function (c) { if (c.code && c.google) by[c.code] = c.google; });
      return by;
    });
    var wait = new Promise(function (resolve) { setTimeout(function () { resolve({}); }, 15000); });
    return Promise.race([ask, wait]);
  }

  // How long a SKU's stock lasts against the forecast, from this week.
  function lasts(D, cur, st, sku) {
    var s = D.skus[sku];
    if (!s || !st || cur < 0) return null;
    var available = (st.present || 0) + (st.intransit || 0);
    var total = available + (st.openpo || 0);
    var weeks = DB.cover(s.f, cur, total);
    var ahead = s.f.slice(cur, cur + SAFE_WEEKS).filter(function (x) { return typeof x === 'number' && isFinite(x); });
    return {
      sku: sku, available: available, openpo: st.openpo || 0, weeks: weeks,
      weekly: ahead.length ? ahead.reduce(function (a, b) { return a + b; }, 0) / ahead.length : null,
      until: weeks === Infinity ? null : new Date(+utc(D.weeks[cur]) + weeks * 7 * DAY),
    };
  }

  function section(id, title, icon, intro) {
    var sec = el('section', 'ins-sec ai-sec');
    sec.id = id;
    var h = el('h3');
    h.innerHTML = icon;
    h.append(document.createTextNode(title));
    sec.append(h);
    if (intro) sec.append(el('p', 'dsubtle ai-intro', intro));
    return sec;
  }
  function factList(rows) {
    var dl = el('dl', 'db-facts');
    rows.forEach(function (f) {
      var d = el('div');
      d.append(el('dt', '', f[0]), el('dd', '', f[1]));
      if (f[2]) d.append(el('dd', 'db-note', f[2]));
      dl.append(d);
    });
    return dl;
  }
  var ICON_CHECK = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2.5 8.5 6 12l7.5-8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  var ICON_BOX = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 5 8 2l6 3v6l-6 3-6-3z M2 5l6 3 6-3 M8 8v6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';

  // ---- Stock-out risk ----
  function renderStockout(box, D, cur, bySku, committed) {
    var items = Object.keys(D.skus).sort().map(function (sku) { return lasts(D, cur, bySku[sku], sku); })
      .filter(function (x) { return x && x.weeks < SAFE_WEEKS; })
      .sort(function (a, b) { return a.weeks - b.weeks; });
    box.replaceChildren();
    if (!items.length) return 0;
    var sec = section('aiStockout', 'Stock-out risk', ICON_BOX,
      'These SKUs have less than ' + SAFE_WEEKS + ' weeks of stock for the forecast. Advertising them now brings in orders you may not be able to fill.');
    var list = el('ul', 'db-list');
    var receipts = DB.receipts() || {};
    items.forEach(function (x) {
      var li = el('li', 'db-card ai-card');
      li.dataset.tone = 'risk';
      var head = el('div', 'db-head');
      head.append(skuHead(x.sku), el('span', 'db-tag ai-tag-risk', 'Low stock'));
      li.append(head, factList([
        ['Available', whole(x.available) + ' units', 'on hand + in transit'],
        ['Open orders', whole(x.openpo) + ' units', 'no arrival date'],
        ['Forecast', x.weekly == null ? '—' : whole(x.weekly) + '/wk', 'next ' + SAFE_WEEKS + ' weeks'],
        ['Lasts', x.weeks < 1 ? 'Under a week' : 'About ' + plural(Math.round(x.weeks), 'week'), x.until ? 'to around ' + day(x.until) : ''],
      ]));
      var hits = committed.filter(function (p) {
        return (p.scope || []).some(function (l) { return l.sku === x.sku && x.until && utc(l.end_date) >= x.until; });
      });
      var line;
      if (hits.length) {
        line = hits.map(function (p) {
          var when = utc(p.start_date) >= x.until ? 'after' : 'while';
          return p.code + ' "' + p.name + '" advertises it ' + day(utc(p.start_date)) + ' – ' + day(utc(p.end_date)) + ', ' + when + ' stock is expected to run out';
        }).join('; ') + '. Move its dates or pause it until stock arrives.';
      } else {
        line = 'No committed campaign advertises it. Hold off on new ads for ' + x.sku + ' until it is restocked.';
      }
      li.append(el('p', 'db-line', line));
      var r = receipts[x.sku];
      li.append(el('p', 'dsubtle ai-small', 'Counts open orders as if they were already here, and doesn’t count deliveries not yet ordered.' +
        (r && r.last_receipt ? ' Last received ' + day(utc(r.last_receipt), true) + (r.every_days ? ', usually every ' + plural(r.every_days, 'day') : '') + '.' : '')));
      if (hits.length) {
        var b = el('button', 'camp-btn', 'Review in Campaigns');
        b.type = 'button';
        b.onclick = goToCampaigns;
        li.append(b);
      }
      list.append(li);
    });
    sec.append(list);
    box.append(sec);
    return items.length;
  }

  // ---- Campaign check-up ----
  function checkup(p, live, D, cur, bySku) {
    var now = today(), start = utc(p.start_date), end = utc(p.end_date);
    var l = p.launch || {}, g = live[p.code];
    var launched = Boolean(l.campaign_id);
    var paused = launched && (g ? g.status === 'PAUSED' : l.status === 'PAUSED');
    var removed = g && g.status === 'REMOVED';
    var ended = end < now;
    var notes = [];   // [tone, text]: tone 'risk' counts toward the tab total
    var chip;
    if (ended) chip = 'Ended';
    else if (!launched) chip = 'Not launched';
    else if (removed) chip = 'Removed in Google';
    else if (paused) chip = 'Paused in Google';
    else chip = start <= now ? 'Running' : 'Scheduled';

    var startsIn = Math.round((start - now) / DAY);
    if (ended) notes.push(['info', 'Ended ' + day(end, true) + '.']);
    else if (p.platform === 'google' && !launched) notes.push(['risk', 'Not on Google Ads yet. Launch it from Campaigns.']);
    else if (removed) notes.push(['risk', 'Removed in Google Ads, so it can’t run.']);
    else if (paused) {
      notes.push([startsIn <= SOON_DAYS ? 'risk' : 'info', startsIn <= 0
        ? 'Paused in Google Ads, so it isn’t running. Enable it there to start.'
        : 'Paused in Google Ads. Enable it there before it starts ' + day(start) + '.']);
    }
    if (!ended && D) {
      var skus = Array.from(new Set((p.scope || []).map(function (x) { return x.sku; })));
      skus.forEach(function (sku) {
        var x = lasts(D, cur, bySku && bySku[sku], sku);
        if (!x) return;
        if (x.until && x.until <= end) {
          notes.push(['risk', sku + ' stock is expected to run out around ' + day(x.until) + ', ' +
            (x.until <= start ? 'before this campaign starts.' : 'before this campaign ends.')]);
        } else {
          notes.push(['ok', sku + ' stock covers the campaign' + (x.until ? ' (lasts to around ' + day(x.until) + ').' : '.')]);
        }
      });
    }
    return { chip: chip, notes: notes, startsIn: startsIn, ended: ended, start: start, end: end, url: l.url };
  }

  function renderCheckup(box, committed, live, D, cur, bySku) {
    box.replaceChildren();
    if (!committed.length) return { n: 0, shown: false };
    var sec = section('aiCheckup', 'Campaign check-up', ICON_CHECK,
      'Your committed campaigns: what Google Ads shows for each, and whether the stock will be there.');
    var list = el('ul', 'ai-camps');
    var attention = 0;
    committed.slice().sort(function (a, b) { return a.start_date.localeCompare(b.start_date); }).forEach(function (p) {
      var c = checkup(p, live, D, cur, bySku);
      var li = el('li', 'ai-camp');
      var top = el('div', 'ai-camp-top');
      var name = el('div', 'ai-camp-name');
      name.append(el('b', '', p.name), el('span', 'ai-code', p.code));
      var chip = el('span', 'ai-chip', c.chip);
      chip.dataset.state = c.chip.split(' ')[0].toLowerCase();
      top.append(name, chip);
      var when = day(c.start) + ' – ' + day(c.end, true) +
        (c.ended ? '' : c.startsIn > 0 ? ' · starts in ' + plural(c.startsIn, 'day') : ' · live now') +
        ' · ₹' + whole(p.daily_budget_yen) + '/day';
      li.append(top, el('p', 'dsubtle ai-when', when));
      var ul = el('ul', 'ai-notes');
      if (c.notes.some(function (n) { return n[0] === 'risk'; })) attention++;
      c.notes.forEach(function (n) {
        var item = el('li', '', n[1]);
        item.dataset.tone = n[0];
        ul.append(item);
      });
      if (c.notes.length) li.append(ul);
      var acts = el('div', 'ai-acts');
      if (c.url && /^https:\/\/ads\.google\.com\//.test(c.url)) {
        var a = el('a', 'camp-btn', 'Open in Google Ads');
        a.href = c.url; a.target = '_blank'; a.rel = 'noopener';
        acts.append(a);
      }
      var v = el('button', 'camp-btn', 'View in Campaigns');
      v.type = 'button';
      v.onclick = goToCampaigns;
      acts.append(v);
      li.append(acts);
      list.append(li);
    });
    sec.append(list);
    box.append(sec);
    return { n: attention, shown: true };
  }

  function render() {
    var boxCheck = document.getElementById('insAdsCheckup'), boxStock = document.getElementById('insAdsStock');
    if (!boxCheck || !boxStock || typeof window.setAdsInsight !== 'function') return;
    Promise.all([DB.data(), plans()]).then(function (r) {
      var D = r[0][0], bySku = r[0][1], committed = r[1];
      var cur = D ? DB.currentWeek(D) : -1;
      if (D && bySku && cur >= 0) {
        var n = renderStockout(boxStock, D, cur, bySku, committed);
        window.setAdsInsight('stockout', n, n > 0);
      } else {
        boxStock.replaceChildren();
        window.setAdsInsight('stockout', 0, false);
      }
      if (!committed.length) { boxCheck.replaceChildren(); window.setAdsInsight('checkup', 0, false); return; }
      var anyLaunched = committed.some(function (p) { return p.launch && p.launch.campaign_id; });
      return (anyLaunched ? googleStatus() : Promise.resolve({})).then(function (live) {
        var res = renderCheckup(boxCheck, committed, live, D && cur >= 0 ? D : null, cur, bySku);
        window.setAdsInsight('checkup', res.n, res.shown);
      });
    }).catch(function () {
      window.setAdsInsight('stockout', 0, false);
      window.setAdsInsight('checkup', 0, false);
    });
  }

  if (typeof window.loadInsights === 'function') {
    var loadInsights = window.loadInsights;
    window.loadInsights = function () { var r = loadInsights.apply(this, arguments); render(); return r; };
  }
  window.APRA_ADS_INSIGHTS = { refresh: render };
})();
