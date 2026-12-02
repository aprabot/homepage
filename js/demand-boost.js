/* Demand boost: SKUs with plenty of stock on hand but a weak forecast, and a
   "Generate demand" button that opens a pre-filled campaign draft.

   Everything comes from data already in the app: the approved forecast
   (window.DATA: weekly actuals `a` and forecast `f` per SKU and postal code)
   and the uploaded stock file (scenarios ?view=inbound). A SKU qualifies when
   its stock on hand covers at least MIN_COVER weeks of forecast AND the
   forecast for the next RECENT weeks is at least MIN_DROP% below its own
   actual sales over the last RECENT weeks. Nothing is shown without both.

   Shown in two places: a card on AI Insights, and a banner on Forecasts when
   the selected SKU qualifies. Loaded after main.js, insights.js and ads.js. */
(function () {
  'use strict';
  var INBOUND = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/scenarios?view=inbound';
  var PLANS = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/amplify-campaigns?view=plans';
  var SKU_LABELS = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/amplify-campaigns/sku-labels';
  var MIN_COVER = 8;      // weeks of forecast the stock on hand must cover
  var MIN_DROP = 15;      // % the forecast must sit below recent actual sales
  var RECENT = 8;         // weeks compared on each side
  var LOOKAHEAD = 12;     // weeks searched for the weakest week
  var LEAD_DAYS = 3;      // campaign starts this many days before that week
  var DAY = 86400000;

  var stockPromise = null, receipts = {};
  function stock() {
    if (!stockPromise) {
      stockPromise = APRA_SESSION.fetch(INBOUND)
        .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then(function (d) {
          receipts = (d.inbound && d.inbound.status === 'ok' && d.inbound.by_sku) || {};
          return (d.stock && d.stock.status === 'ok' && d.stock.by_sku) || null;
        })
        .catch(function () { stockPromise = null; return null; });
    }
    return stockPromise;
  }

  // Product names set on Campaigns (manual or picked from Shopify).
  var labelsPromise = null;
  function labels() {
    if (!labelsPromise) {
      labelsPromise = APRA_SESSION.fetch(SKU_LABELS)
        .then(function (r) { return r.ok ? r.json() : {}; })
        .catch(function () { labelsPromise = null; return {}; });
    }
    return labelsPromise;
  }

  // Every campaign code the org has used, withdrawn plans included.
  function usedCodes() {
    return APRA_SESSION.fetch(PLANS)
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (d) {
        var used = {};
        ((d && d.plans) || []).forEach(function (p) { used[p.code] = true; });
        return used;
      })
      .catch(function () { return {}; });
  }

  function iso(d) { return d.toISOString().slice(0, 10); }
  function utc(text) { return new Date(text + 'T00:00:00Z'); }
  function today() { var n = new Date(); return new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())); }
  function avg(xs) { return xs.length ? xs.reduce(function (s, x) { return s + x; }, 0) / xs.length : null; }
  function fine(x) { return typeof x === 'number' && isFinite(x); }
  function short(d) { return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }); }
  function long(d) { return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); }
  function whole(n) { return Math.round(n).toLocaleString(); }

  // Weeks of forecast `qty` lasts from week `from`.
  function cover(f, from, qty) {
    for (var i = from, n = 0; i < f.length; i++, n++) {
      if (!fine(f[i])) return n;
      if (qty < f[i]) return n + qty / f[i];
      qty -= f[i];
    }
    return Infinity;
  }

  // Index of the forecast week that contains today, or -1.
  function currentWeek(D) {
    var now = today();
    return D.weeks.findIndex(function (w) { var s = utc(w); return s <= now && now < new Date(+s + 7 * DAY); });
  }

  function analyse(D, bySku) {
    var now = today();
    var cur = currentWeek(D);
    if (cur < 0) return [];
    var out = [];
    Object.keys(D.skus).sort().forEach(function (sku) {
      var s = D.skus[sku], st = bySku[sku];
      if (!st || !(st.present > 0)) return;
      var actual = s.a.slice(0, cur).filter(fine).slice(-RECENT);
      var ahead = s.f.slice(cur, cur + RECENT).filter(fine);
      if (actual.length < RECENT || ahead.length < RECENT) return;
      var was = avg(actual), will = avg(ahead);
      var drop = was > 0 ? (was - will) / was * 100 : 0;
      var weeks = cover(s.f, cur, st.present);
      if (weeks < MIN_COVER || drop < MIN_DROP) return;
      // Weakest week that still leaves LEAD_DAYS to start the campaign.
      var low = -1;
      for (var i = cur; i < Math.min(D.weeks.length, cur + LOOKAHEAD); i++) {
        if (!fine(s.f[i]) || +utc(D.weeks[i]) - LEAD_DAYS * DAY < +now) continue;
        if (low < 0 || s.f[i] < s.f[low]) low = i;
      }
      if (low < 0) return;
      var weekStart = utc(D.weeks[low]);
      // Postal codes where this SKU sells, busiest first in that week.
      var zips = Object.keys(s.byZip || {}).filter(function (z) { return /^[A-Z0-9 -]{2,12}$/.test(z); })
        .sort(function (x, y) { return ((s.byZip[y].f || [])[low] || 0) - ((s.byZip[x].f || [])[low] || 0); })
        .slice(0, 100);
      // Cities of the warehouses holding it ("Mumbai DC" -> "Mumbai"), most stock first.
      var cities = (st.sites || []).filter(function (x) { return x.present > 0 && x.name; })
        .sort(function (x, y) { return y.present - x.present; })
        .map(function (x) { return x.name.replace(/\s+(DC|FC|WH|warehouse|depot|hub)\s*\d*$/i, '').trim(); })
        .filter(function (c, i, all) { return c && all.indexOf(c) === i; });
      out.push({
        sku: sku, onHand: st.present, cities: cities, coverWeeks: weeks, recentWeekly: was, forecastWeekly: will, drop: drop,
        lowWeek: D.weeks[low], lowUnits: s.f[low], zips: zips,
        start: iso(new Date(+weekStart - LEAD_DAYS * DAY)), end: iso(new Date(+weekStart + 6 * DAY)),
      });
    });
    return out.sort(function (a, b) { return b.coverWeeks - a.coverWeeks; });
  }

  // Promise of qualifying SKUs; [] when the forecast or stock isn't there.
  // The forecast (window.DATA) can arrive after this page asks; wait up to a minute.
  function forecast() {
    return new Promise(function (resolve) {
      var tries = 0;
      (function check() {
        var D = window.DATA;
        if (D && D.skus && D.weeks) return resolve(D);
        if (++tries > 200) return resolve(null);
        setTimeout(check, 300);
      })();
    });
  }
  function find() {
    return Promise.all([forecast(), stock()]).then(function (r) {
      return r[0] && r[1] ? analyse(r[0], r[1]) : [];
    });
  }

  // Suggested ad text from what the app knows: the product name (if one is
  // set), that it's in stock, and where it ships from. Nothing invented:
  // no prices, offers or claims. Every line fits Google's limits.
  function adText(item, name) {
    var named = Boolean(name);
    name = name || item.sku;
    function fit(list, max, n) {
      var seen = {};
      return list.filter(function (t) {
        var k = t.toLowerCase();
        if (!t || t.length > max || seen[k]) return false;
        seen[k] = 1; return true;
      }).slice(0, n);
    }
    var c = item.cities;
    var where = c.length > 3 ? c.slice(0, 3).join(', ') + ' and more' : c.length > 1 ? c.slice(0, -1).join(', ') + ' and ' + c[c.length - 1] : c[0];
    var headlines = fit([
      name, 'In Stock & Ready To Ship', 'Order ' + name + ' Today', 'Buy ' + name + ' Online',
      c[0] ? 'Ships From ' + c[0] : '', c[1] ? 'Ships From ' + c[1] : '', 'Shop ' + name + ' Now',
      'Order Now, Ready To Ship', 'Plenty In Stock Now',
    ], 30, 15);
    var descriptions = fit([
      name + ' is in stock and ready to ship. Order today.',
      where ? 'Ships from our ' + where + ' warehouses. Order online in minutes.' : '',
      'In stock now and ready to ship. Order online in minutes.',
      'Plenty in stock this week. Order online today.',
    ], 90, 4);
    var kw = name.toLowerCase();
    var keywords = fit([kw, 'buy ' + kw, kw + ' online', kw + ' price', kw + ' near me']
      .concat(c.slice(0, 5).map(function (city) { return kw + ' ' + city.toLowerCase(); })), 80, 200)
      .filter(function (k) { return k.split(/\s+/).length <= 10; });
    // Display path: whole words of the name, joined by hyphens, up to 15 characters.
    var path = '';
    (named ? name : item.sku).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).some(function (w) {
      var next = path ? path + '-' + w : w;
      if (next.length > 15) return true;
      path = next; return false;
    });
    return {
      ad_group_name: item.sku + ' demand boost', match_type: 'BROAD',
      keywords: keywords, headlines: headlines, descriptions: descriptions,
      path1: path || '',
    };
  }

  function draft(item, name) {
    var wk = utc(item.lowWeek);
    var stamp = item.lowWeek.slice(5).replace('-', '');
    return {
      ad: adText(item, name),
      name: 'Demand boost · ' + item.sku + ' · week of ' + short(wk),
      code: ('BOOST-' + item.sku.replace(/[^A-Z0-9]/gi, '') + '-' + stamp).toUpperCase().slice(0, 40),
      platform: 'google', objective: 'Sales',
      start_date: item.start, end_date: item.end,
      scope: [{ sku: item.sku, postal_codes: item.zips, share: 100, start_date: item.start, end_date: item.end }],
      note: 'Pre-filled for ' + item.sku + ': ' + whole(item.onHand) + ' units on hand, forecast down ' +
        Math.round(item.drop) + '% with its weakest week starting ' + long(wk) + '. ' +
        'The ad text is a suggestion' + (name ? '' : ' built from the SKU code, since it has no product name yet: add the words shoppers search for') +
        '. Add the daily budget, check the ad, then save.',
    };
  }
  function generate(item) {
    if (typeof window.openCampaignDraft !== 'function') return;
    Promise.all([labels(), usedCodes()]).then(function (r) {
      var l = r[0], used = r[1];
      var name = l && l[item.sku] && typeof l[item.sku].label === 'string' ? l[item.sku].label.trim() : '';
      var d = draft(item, name);
      // Codes stay taken after a plan is withdrawn: add -2, -3, ... until free.
      var base = d.code, n = 1;
      while (used[d.code]) { n++; d.code = base.slice(0, 40 - String(n).length - 1) + '-' + n; }
      window.openCampaignDraft(d);
    });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  var BOLT = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9 1 3 9h4l-1 6 6-8H8z" fill="currentColor"/></svg>';
  function button(item) {
    var b = el('button', 'dbtn db-go');
    b.type = 'button';
    b.innerHTML = BOLT + '<span>Generate demand</span>';
    b.setAttribute('aria-label', 'Generate demand for ' + item.sku + ': open a pre-filled campaign');
    b.onclick = function () { generate(item); };
    return b;
  }
  function facts(item) {
    var dl = el('dl', 'db-facts');
    [['On hand', whole(item.onHand) + ' units'],
     ['Stock lasts', item.coverWeeks === Infinity ? 'Past the forecast' : Math.round(item.coverWeeks) + ' weeks'],
     ['Forecast', whole(item.forecastWeekly) + '/wk', 'down ' + Math.round(item.drop) + '% from ' + whole(item.recentWeekly) + '/wk sold'],
     ['Weakest week', short(utc(item.lowWeek)), whole(item.lowUnits) + ' units']].forEach(function (f) {
      var d = el('div');
      d.append(el('dt', '', f[0]), el('dd', '', f[1]));
      if (f[2]) d.append(el('dd', 'db-note', f[2]));
      dl.append(d);
    });
    return dl;
  }
  function campaignLine(item) {
    return 'Suggested campaign ' + long(utc(item.start)) + ' – ' + long(utc(item.end)) +
      ', starting ' + LEAD_DAYS + ' days before that week' + (item.zips.length ? ', in ' + item.zips.length + ' postal code' + (item.zips.length === 1 ? '' : 's') + ' where it sells' : '') + '.';
  }

  // ---- AI Insights: the Ads insights tab (falls back to above the forecast
  // brief if the page has no tabs) ----
  function renderInsights() {
    var content = document.getElementById('insightsContent');
    var slot = document.getElementById('insAdsBoost') || document.getElementById('insAdsBody');
    if (!content && !slot) return;
    var sec = document.getElementById('dbInsights');
    if (!sec) {
      sec = el('section', 'ins-sec db-sec');
      sec.id = 'dbInsights';
      sec.hidden = true;
      if (slot) slot.append(sec); else content.parentNode.insertBefore(sec, content);
    }
    find().then(function (items) {
      sec.replaceChildren();
      if (items.length) {
        var h = el('h3');
        h.innerHTML = BOLT;
        h.append(document.createTextNode('Demand boost'));
        sec.append(h, el('p', 'dsubtle db-intro', 'Stock is sitting on the shelf while the forecast drops. A campaign before the weakest week can move it.'));
        var list = el('ul', 'db-list');
        items.forEach(function (item) {
          var li = el('li', 'db-card');
          var head = el('div', 'db-head');
          var skuEl = el(typeof window.openSkuForecast === 'function' ? 'button' : 'b', 'db-sku ins-sku', item.sku);
        if (skuEl.tagName === 'BUTTON') { skuEl.type = 'button'; skuEl.title = 'Open the ' + item.sku + ' forecast'; skuEl.onclick = function () { window.openSkuForecast(item.sku); }; }
        head.append(skuEl, el('span', 'db-tag', 'High stock · low forecast'));
          li.append(head, facts(item), el('p', 'db-line', campaignLine(item)), button(item));
          list.append(li);
        });
        sec.append(list);
      }
      sec.hidden = !items.length;
      if (typeof window.setAdsInsight === 'function') window.setAdsInsight('boost', items.length, items.length > 0);
    });
  }
  if (typeof window.loadInsights === 'function') {
    var loadInsights = window.loadInsights;
    window.loadInsights = function (force) { var r = loadInsights.apply(this, arguments); renderInsights(); return r; };
  }

  // ---- Forecasts banner for the selected SKU ----
  var banner = null;
  function renderForecastBanner() {
    var name = document.getElementById('selName'), filter = document.getElementById('fclySkuFilter');
    if (!name || !filter) return;
    var row = name.parentNode;
    if (!banner) {
      banner = el('div', 'db-banner');
      banner.hidden = true;
      row.parentNode.insertBefore(banner, row.nextSibling);
    }
    var sku = filter.value;
    if (!sku || sku === 'ALL') { banner.hidden = true; return; }
    find().then(function (items) {
      if (filter.value !== sku) return;
      var item = items.filter(function (i) { return i.sku === sku; })[0];
      banner.replaceChildren();
      if (!item) { banner.hidden = true; return; }
      var text = el('div', 'db-banner-text');
      text.append(el('b', '', 'High stock, low forecast'),
        el('span', '', whole(item.onHand) + ' units on hand last about ' +
          (item.coverWeeks === Infinity ? 'past the forecast' : Math.round(item.coverWeeks) + ' weeks') +
          '. Forecast is down ' + Math.round(item.drop) + '%, weakest in the week of ' + long(utc(item.lowWeek)) + '.'));
      banner.append(text, button(item));
      banner.hidden = false;
    });
  }
  var selName = document.getElementById('selName');
  if (selName) new MutationObserver(renderForecastBanner).observe(selName, { childList: true, characterData: true, subtree: true });

  window.APRA_DEMAND_BOOST = {
    find: find, cover: cover, currentWeek: currentWeek,
    // [forecast, stock by SKU]; either is null when not available.
    data: function () { return Promise.all([forecast(), stock()]); },
    receipts: function () { return receipts; },
    refresh: function () { stockPromise = null; renderInsights(); renderForecastBanner(); } };
})();
