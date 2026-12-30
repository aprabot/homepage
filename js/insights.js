(function () {
  var INSIGHTS_API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/insights';
  var loaded = false;
  var lastData = null;
  var fetchPromise = null;

  // GET /insights now requires the signed-in user's Cognito ID token — the
  // API resolves it to an organization and serves only that org's data.
  // Reusable by other features (e.g. the PDF report) that want the same
  // insights payload without duplicating the fetch/cache logic.
  window.fetchInsights = function () {
    if (lastData) return Promise.resolve(lastData);
    if (fetchPromise) return fetchPromise;
    fetchPromise = APRA_SESSION.fetch(INSIGHTS_API)
      .then(function (r) {
        if (r.status === 404) { var none = new Error('none'); none.none = true; throw none; } // no brief written yet
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        if (data.error) throw new Error(data.error);
        lastData = data;
        return data;
      })
      .finally(function () { fetchPromise = null; });
    return fetchPromise;
  };

  // lastData never expired on its own (no TTL, unlike apra_forecast_cache) —
  // approving a new scenario left both the AI Insights tab and Generate
  // report's embedded insights (headline/summary/findings) frozen on
  // whatever was cached before, until a full page reload reset this
  // closure's state. Called from approveScenario() right alongside its own
  // forecast-cache invalidation, so the very next access (opening AI
  // Insights, or generating a report) fetches fresh instead of reusing this.
  // Deliberately just clears state rather than eagerly re-fetching — no
  // point spending the round-trip if nothing looks at insights again this
  // session.
  window.invalidateInsights = function () {
    loaded = false;
    lastData = null;
  };

  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) +
      ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  function node(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  // A SKU named anywhere on this page opens its forecast.
  window.openSkuForecast = function (sku) {
    var li = document.querySelector('.dnav li[title="Forecasts"]');
    if (li) li.click();
    if (typeof window.selectSku === 'function') window.selectSku(sku);
    window.scrollTo(0, 0);
  };
  function skuLink(sku) {
    var b = node('button', 'ins-sku', sku);
    b.type = 'button';
    b.title = 'Open the ' + sku + ' forecast';
    b.onclick = function (e) { e.stopPropagation(); window.openSkuForecast(sku); };
    return b;
  }
  // Text with every "SKU-123" turned into a link; the rest stays plain text.
  function withSkus(el, text) {
    String(text || '').split(/(\bSKU-\d+\b)/).forEach(function (part, i) {
      if (!part) return;
      el.append(i % 2 ? skuLink(part) : document.createTextNode(part));
    });
    return el;
  }

  // Opens Lyra with a question about one item. Never sends it; the user
  // reviews it first, like every other chat-adjacent feature. A draft the
  // user typed themselves is kept; one this page filled in is replaced.
  var lastPrefill = '';
  function askLyra(question) {
    if (typeof window.cbOpen === 'function') window.cbOpen();
    var input = document.getElementById('cbText');
    if (!input) return;
    if (!input.value || input.value === lastPrefill) { input.value = question; lastPrefill = question; }
    input.focus();
  }
  window.askLyra = askLyra; // also used by js/insights-story.js

  function askBtn(question, about) {
    var b = node('button', 'ins-ask', 'Ask Lyra');
    b.type = 'button';
    b.setAttribute('aria-label', 'Ask Lyra about ' + about);
    b.onclick = function () { askLyra(question); };
    return b;
  }

  // Pulls what a finding is about (a SKU or a week) and its number out of
  // Lyra's sentence, so they can be shown large. Only text that is in the
  // sentence is used; if nothing matches, the card shows the sentence alone.
  function parseFinding(f) {
    var d = String(f.detail || '');
    var conf = null;
    var c = d.match(/,?\s*with a confidence level of (\w+)\s*\.?/i);
    if (c) { conf = c[1]; d = d.replace(c[0], '.').replace(/\.\.$/, '.'); }
    var subject = null, metric = null;
    var sku = d.match(/\bSKU[-_A-Za-z0-9]*\d\b/);
    var day = d.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    if (sku) subject = sku[0];
    else if (day) subject = 'Week of ' + new Date(Date.UTC(+day[1], +day[2] - 1, +day[3]))
      .toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    var units = d.match(/([\d,]+(?:\.\d+)?)\s+(?:total\s+)?(?:forecast(?:ed)?\s+)?units\b/i);
    var pct = d.match(/[+\-−]?\d[\d,]*(?:\.\d+)?%/);
    if (units) metric = units[1] + ' units';
    else if (pct) metric = pct[0].replace('-', '−');
    return { subject: subject, metric: metric, conf: conf, detail: d };
  }

  function findingCard(f) {
    var p = parseFinding(f);
    var el = node('li', 'ins-card');
    el.append(node('p', 'ins-card-label', f.title));
    if (p.metric) {
      var big = node('p', 'ins-card-value');
      big.append(node('b', '', p.metric));
      if (p.subject) big.append(/^SKU-\d+$/.test(p.subject) ? withSkus(node('span', ''), p.subject) : node('span', '', p.subject));
      el.append(big);
    }
    // When the big number and its SKU/week already say it, Lyra's sentence
    // only repeats them: keep it for screen readers and the tooltip.
    if (p.metric && p.subject) {
      el.title = p.detail;
      el.append(node('p', 'ins-sr', p.detail));
    } else {
      el.append(withSkus(node('p', 'ins-card-detail'), p.detail));
    }
    var foot = node('div', 'ins-card-foot');
    if (p.conf) {
      var level = p.conf.toLowerCase();
      var chip = node('span', 'ins-conf', p.conf.charAt(0).toUpperCase() + p.conf.slice(1) + ' confidence');
      chip.dataset.level = /high/.test(level) ? 'high' : /med/.test(level) ? 'medium' : 'low';
      foot.append(chip);
    }
    foot.append(askBtn('Tell me more about this finding: "' + f.title + ': ' + p.detail + '"', f.title));
    el.append(foot);
    return el;
  }

  function listItem(text, question) {
    var el = node('li', '');
    el.append(withSkus(node('p', ''), text), askBtn(question, text.slice(0, 60)));
    return el;
  }

  // Plain-text narration for the "read brief aloud" button — same content
  // as the visible cards, in reading order, joined into flowing sentences
  // rather than the bullet-list shape the page itself uses.
  function narrateInsights(data) {
    var parts = [];
    if (data.tagline) parts.push(data.tagline + '.');
    if (data.headline) parts.push(data.headline + '.');
    if (data.summary) parts.push(data.summary);
    var findings = data.key_findings || [];
    if (findings.length) {
      parts.push('Key findings:');
      findings.forEach(function (f) { parts.push(f.title + ': ' + f.detail + '.'); });
    }
    var watch = data.watch_areas || data.risks || [];
    if (watch.length) parts.push('Watch areas: ' + watch.join('. ') + '.');
    var opps = data.opportunities || [];
    if (opps.length) parts.push('Opportunities: ' + opps.join('. ') + '.');
    return parts.join(' ');
  }

  function render(data) {
    var taglineEl = document.getElementById('insightsTagline');
    taglineEl.textContent = data.tagline || '';
    taglineEl.hidden = !data.tagline;   // older briefs have no tagline
    document.getElementById('insightsHeadline').textContent = data.headline || '';
    var summaryEl = document.getElementById('insightsSummary');
    summaryEl.replaceChildren();
    withSkus(summaryEl, data.summary || '');

    // "Ask Lyra" opens the chat pre-filled with a question about this brief.
    var ask = document.getElementById('insightsAskLyraBtn');
    ask.hidden = false;
    ask.onclick = function () {
      askLyra('Can you go deeper on this: "' + (data.tagline || data.headline || 'today’s AI Insights brief') + '"?');
    };

    var speakSlot = document.getElementById('insightsSpeakSlot');
    speakSlot.innerHTML = '';
    if (typeof window.cbSpeakBtn === 'function') {
      var speakBtn = window.cbSpeakBtn(narrateInsights(data), 'ins-speak');
      if (speakBtn) { speakBtn.title = 'Read the brief aloud'; speakSlot.appendChild(speakBtn); }
    }

    // What the brief is based on, as numbers rather than a line of text.
    var based = data.based_on || {};
    var stats = document.getElementById('insightsStats');
    stats.innerHTML = '';
    [['Forecast error', based.overall_wape != null ? based.overall_wape + '%' : null, 'WAPE over the backtest'],
     ['Backtest', based.backtest_weeks != null ? based.backtest_weeks + ' weeks' : null, 'checked against actual sales'],
     ['Looking ahead', based.forward_weeks != null ? based.forward_weeks + ' weeks' : null, 'of forecast covered']]
      .forEach(function (s) {
        if (s[1] == null) return;
        var d = node('div', '');
        d.title = s[2];
        d.append(node('dt', '', s[0]), node('dd', '', s[1]));
        stats.append(d);
      });
    stats.hidden = !stats.children.length;

    var findings = data.key_findings || [];
    var fl = document.getElementById('insightsFindings');
    fl.innerHTML = '';
    findings.forEach(function (f) { fl.appendChild(findingCard(f)); });
    document.getElementById('insightsFindingsSec').hidden = !findings.length;

    var watch = data.watch_areas || data.risks || [];
    var wl = document.getElementById('insightsWatch');
    wl.innerHTML = '';
    watch.forEach(function (r) { wl.appendChild(listItem(r, 'What should I do about this: "' + r + '"?')); });
    document.getElementById('insightsWatchSec').hidden = !watch.length;

    var opps = data.opportunities || [];
    var ol = document.getElementById('insightsOpportunities');
    ol.innerHTML = '';
    opps.forEach(function (o) { ol.appendChild(listItem(o, 'How can I act on this opportunity: "' + o + '"?')); });
    document.getElementById('insightsOppSec').hidden = !opps.length;

    document.getElementById('insightsSubtitle').textContent = data.generated_at ? 'Generated ' + fmtDate(data.generated_at) : '';

    // Which scenario this brief was written for (older briefs don't say).
    var scenarioRef = document.getElementById('insightsScenarioRef');
    scenarioRef.innerHTML = '';
    scenarioRef.hidden = !data.scenario_id;
    if (data.scenario_id) {
      scenarioRef.append(document.createTextNode('From scenario '));
      var link = node('a', '', data.scenario_label || data.scenario_id);
      link.href = '#';
      link.onclick = function (e) {
        e.preventDefault();
        if (typeof window.viewScenario === 'function') window.viewScenario(data.scenario_id);
      };
      scenarioRef.append(link);
    }

    document.getElementById('insightsLoading').style.display = 'none';
    document.getElementById('insightsError').style.display = 'none';
    document.getElementById('insightsContent').style.display = '';
    renderAhead();
  }

  // ---- Next 12 weeks: total forecast per week, with the same week last
  // year as a tick, from the approved forecast (window.DATA.all). ----
  var AHEAD = 12;
  function weekDay(iso, year) {
    return new Date(iso + 'T00:00:00Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: year ? 'numeric' : undefined, timeZone: 'UTC' });
  }
  function num(n) { return Math.round(n).toLocaleString(); }
  function waitForForecast(cb, tries) {
    var D = window.DATA;
    if (D && D.all && D.weeks) return cb(D);
    if ((tries || 0) > 200) return;
    setTimeout(function () { waitForForecast(cb, (tries || 0) + 1); }, 300);
  }
  function renderAhead() {
    waitForForecast(function (D) {
      var stats = document.getElementById('insightsStats');
      var sec = document.getElementById('insAhead');
      if (!sec) {
        sec = node('section', 'ins-sec ins-ahead');
        sec.id = 'insAhead';
        stats.after(sec);
      }
      sec.replaceChildren();
      var now = new Date(), today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
      var cur = D.weeks.findIndex(function (w) { var t = Date.parse(w + 'T00:00:00Z'); return t <= today && today < t + 7 * 864e5; });
      var fine = function (x) { return typeof x === 'number' && isFinite(x); };
      if (cur < 0) { sec.hidden = true; return; }
      var rows = [];
      for (var i = cur; i < Math.min(D.weeks.length, cur + AHEAD); i++) {
        if (!fine(D.all.f[i])) break;
        rows.push({ week: D.weeks[i], f: D.all.f[i], ly: D.all.lastYear && fine(D.all.lastYear[i]) ? D.all.lastYear[i] : null });
      }
      if (rows.length < 4) { sec.hidden = true; return; }
      sec.hidden = false;
      var sum = function (k) { return rows.reduce(function (a, r) { return a + (r[k] || 0); }, 0); };
      var avg = sum('f') / rows.length;
      var hasLy = rows.every(function (r) { return r.ly != null; });
      var vsLy = hasLy ? (sum('f') - sum('ly')) / sum('ly') * 100 : null;
      var hi = rows.reduce(function (a, r) { return r.f > a.f ? r : a; });
      var lo = rows.reduce(function (a, r) { return r.f < a.f ? r : a; });

      sec.append(node('h3', '', 'Next ' + rows.length + ' weeks'));
      var line = 'The forecast averages ' + num(avg) + ' units a week' +
        (vsLy == null ? '' : ', ' + Math.abs(vsLy).toFixed(0) + '% ' + (vsLy >= 0 ? 'above' : 'below') + ' the same weeks last year') +
        '. Busiest: week of ' + weekDay(hi.week) + ' (' + num(hi.f) + '). Quietest: week of ' + weekDay(lo.week) + ' (' + num(lo.f) + ').';
      sec.append(node('p', 'ins-ahead-sum', line));

      var max = Math.max.apply(null, rows.map(function (r) { return Math.max(r.f, r.ly || 0); })) || 1;
      var chart = node('ol', 'ins-ahead-bars');
      chart.setAttribute('aria-label', 'Weekly forecast, next ' + rows.length + ' weeks');
      rows.forEach(function (r) {
        var li = node('li', '');
        li.tabIndex = 0;
        if (r === hi) li.dataset.mark = 'hi';
        if (r === lo) li.dataset.mark = 'lo';
        var label = 'Week of ' + weekDay(r.week, true) + ': ' + num(r.f) + ' units forecast' +
          (r.ly != null ? ', ' + num(r.ly) + ' last year' : '');
        li.setAttribute('aria-label', label);
        var col = node('span', 'ins-ahead-col');
        var bar = node('span', 'ins-ahead-bar');
        bar.style.height = (r.f / max * 100) + '%';
        col.append(bar);
        if (r.ly != null) {
          var tick = node('span', 'ins-ahead-ly');
          tick.style.bottom = (r.ly / max * 100) + '%';
          col.append(tick);
        }
        var tip = node('span', 'ins-ahead-tip');
        tip.setAttribute('aria-hidden', 'true');
        tip.append(node('b', '', 'Week of ' + weekDay(r.week, true)), node('span', '', num(r.f) + ' forecast'));
        if (r.ly != null) tip.append(node('span', '', num(r.ly) + ' last year (' + (r.f >= r.ly ? '+' : '−') + Math.abs((r.f - r.ly) / r.ly * 100).toFixed(0) + '%)'));
        li.append(col, node('span', 'ins-ahead-x', weekDay(r.week)), tip);
        chart.append(li);
      });
      sec.append(chart);
      if (hasLy || rows.some(function (r) { return r.ly != null; })) {
        var legend = node('p', 'ins-ahead-legend');
        legend.append(node('span', 'ins-key-f'), document.createTextNode('Forecast, units per week'),
          node('span', 'ins-key-ly'), document.createTextNode('Same week last year'));
        sec.append(legend);
      }
    });
  }

  window.loadInsights = function (force) {
    if (loaded && !force) return;
    if (force) lastData = null;
    var loadingEl = document.getElementById('insightsLoading');
    var errorEl = document.getElementById('insightsError');
    var contentEl = document.getElementById('insightsContent');
    loadingEl.style.display = '';
    document.getElementById('insightsLoadingText').textContent = 'Loading insights…';
    errorEl.style.display = 'none';
    contentEl.style.display = 'none';

    window.fetchInsights()
      .then(function (data) {
        loaded = true;
        render(data);
      })
      .catch(function (err) {
        loadingEl.style.display = 'none';
        errorEl.style.display = '';
        errorEl.textContent = err && err.none
          ? 'Lyra writes a brief here each time a forecast is approved. There isn’t one for the current plan yet.'
          : 'Could not load insights right now (' + err.message + ').';
      });
  };

  // ---- Tabs: Forecast insights / Ads insights (arrow keys move between them).
  var tabs = [document.getElementById('insTabForecast'), document.getElementById('insTabAds')];
  if (tabs[0] && tabs[1]) {
    var pick = function (tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
        document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
      });
      if (focus) tab.focus();
    };
    tabs.forEach(function (t, i) {
      t.addEventListener('click', function () { pick(t); });
      t.addEventListener('keydown', function (e) {
        var to = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length]
          : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : null;
        if (to) { e.preventDefault(); pick(to, true); }
      });
    });
    window.showInsightsTab = function (name) { pick(name === 'ads' ? tabs[1] : tabs[0]); };
  }
  // Ads insights sections report in here: how many items need attention
  // (the tab's count) and whether they showed anything. The empty state
  // appears only once every section has answered and none showed anything.
  var adsSections = { checkup: null, stockout: null, boost: null };
  window.setAdsInsight = function (key, attention, shown) {
    adsSections[key] = { n: attention || 0, shown: Boolean(shown) };
    var keys = Object.keys(adsSections), total = 0, answered = 0, anyShown = false;
    keys.forEach(function (k) {
      var v = adsSections[k];
      if (!v) return;
      answered++; total += v.n; anyShown = anyShown || v.shown;
    });
    var count = document.getElementById('insAdsCount');
    if (count) { count.textContent = total; count.hidden = !total; }
    var loading = document.getElementById('insAdsLoading');
    if (loading) loading.hidden = anyShown || answered === keys.length;
    var empty = document.getElementById('insAdsEmpty');
    if (empty) empty.hidden = !(answered === keys.length && !anyShown);
    renderAdsSummary();
  };
  // One line on top of the Ads tab: what needs doing, each part jumping to its section.
  var ADS_PARTS = [
    ['checkup', 'aiCheckup', 'campaign needs attention', 'campaigns need attention'],
    ['stockout', 'aiStockout', 'SKU is low on stock', 'SKUs are low on stock'],
    ['boost', 'dbInsights', 'SKU could use a demand boost', 'SKUs could use a demand boost'],
  ];
  function renderAdsSummary() {
    var pane = document.getElementById('insPaneAds');
    if (!pane) return;
    var box = document.getElementById('insAdsSummary');
    if (!box) {
      box = node('div', 'ins-ads-summary');
      box.id = 'insAdsSummary';
      box.setAttribute('aria-label', 'Summary');
      pane.insertBefore(box, pane.firstChild);
    }
    box.replaceChildren();
    var parts = ADS_PARTS.filter(function (p) { return adsSections[p[0]] && adsSections[p[0]].n > 0; });
    box.hidden = !parts.length;
    parts.forEach(function (p) {
      var n = adsSections[p[0]].n;
      var b = node('button', 'ins-ads-jump');
      b.type = 'button';
      b.append(node('b', '', String(n)), document.createTextNode(' ' + (n === 1 ? p[2] : p[3])));
      b.onclick = function () {
        var target = document.getElementById(p[1]);
        if (target) { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); }
      };
      box.append(b);
    });
  }

  var toCampaigns = document.getElementById('insAdsCampaigns');
  if (toCampaigns) toCampaigns.onclick = function () {
    var li = document.querySelector('.dnav li[title="Campaigns"]');
    if (li) li.click();
  };
})();
