/* AI Insights: the organization's insights story, drawn from data. It is the whole page.

   GET /insights?view=story returns orgs/<org>/insights/story.json, written per
   organization; a 404 means it has none, and the page says so in one line. This file
   only knows block types, never an organization's figures:
     line     units over time, one line per series        {x, series:[{name,tone,values,label:[i]}]}
     soldlost stacked sold + lost bars with a % label     {x, sold, lost, pct, legend:[sold,lost]}
     hbars    labelled horizontal bars out of a maximum   {max, suffix, rows:[{label,value}], note}
     bars     one series of vertical bars                 {x, values, tone}
     share    100% stacked bars                           {x, series:[{name,tone,values}]}
     kpis     big figures                                 {items:[{value,label,from?}]}
     pins     before -> after per area, in groups         {legend, groups:[{title,rows:[{pin,a,b}],change}]}
     callout, text, actions ({items:[{title,text}]}), table ({columns, rows}), grid ({blocks}).
   Text is set with textContent; **bold** in a string becomes <b>. Colors come from
   CSS tokens (--st-*) so dark and light themes each use their own validated steps.
   Loaded after insights.js. */
(function () {
  'use strict';
  var API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/insights?view=story';
  var SVGNS = 'http://www.w3.org/2000/svg';
  var box = document.getElementById('insStory'), status = document.getElementById('insStoryState');
  if (!box) return;
  var state = { loaded: false, loading: false };

  function node(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function svg(tag, attrs) { var n = document.createElementNS(SVGNS, tag); for (var k in attrs) n.setAttribute(k, attrs[k]); return n; }
  function num(v) { return typeof v === 'number' ? v.toLocaleString() : String(v); }
  // Plain text with **bold** runs, never HTML from the data.
  function rich(el, text) {
    String(text || '').split(/(\*\*[^*]+\*\*)/).forEach(function (part) {
      if (/^\*\*[^*]+\*\*$/.test(part)) el.append(node('b', '', part.slice(2, -2)));
      else if (part) el.append(document.createTextNode(part));
    });
    return el;
  }
  function nice(max) {
    if (!(max > 0)) return 1;
    var p = Math.pow(10, Math.floor(Math.log10(max))), m = max / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
  }

  // One shared tooltip for every chart: marks carry data-tip.
  var tip = node('div', 'st-tip');
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.append(tip);
  function bindTips(root) {
    root.addEventListener('mousemove', function (e) {
      var t = e.target.closest && e.target.closest('[data-tip]');
      if (!t || !root.contains(t)) { tip.hidden = true; return; }
      tip.textContent = t.getAttribute('data-tip');
      tip.hidden = false;
      var x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8), y = e.clientY - tip.offsetHeight - 12;
      tip.style.left = x + 'px';
      tip.style.top = (y < 8 ? e.clientY + 16 : y) + 'px';
    });
    root.addEventListener('mouseleave', function () { tip.hidden = true; });
  }

  function legend(items) {
    var l = node('div', 'st-legend');
    items.forEach(function (it) { var s = node('span', ''); s.append(node('i', 'st-key st-' + it.tone)); s.append(it.name); l.append(s); });
    return l;
  }
  function figure(title, subtitle) {
    var f = node('figure', 'st-fig');
    if (title) f.append(node('figcaption', 'st-fig-title', title));
    if (subtitle) f.append(node('p', 'st-fig-sub', subtitle));
    return f;
  }

  // Axes for a chart W x H with a y scale 0..top; returns the plot frame.
  function frame(W, H, top, x, aria, unit) {
    var s = svg('svg', { viewBox: '0 0 ' + W + ' ' + H, class: 'st-svg', role: 'img', 'aria-label': aria });
    var L = 46, R = 12, T = 22, B = 26, pw = W - L - R, ph = H - T - B;
    for (var i = 0; i <= 4; i++) {
      var v = top * i / 4, y = T + ph - ph * i / 4;
      s.append(svg('line', { x1: L, x2: W - R, y1: y, y2: y, class: i ? 'st-grid' : 'st-base' }));
      var t = svg('text', { x: L - 8, y: y + 4, 'text-anchor': 'end', class: 'st-axis' }); t.textContent = (v >= 1000 ? (v / 1000).toLocaleString() + 'k' : String(Math.round(v * 10) / 10)) + (unit || ''); s.append(t);
    }
    var step = pw / x.length;
    x.forEach(function (lab, i) { var t = svg('text', { x: L + step * (i + 0.5), y: H - 8, 'text-anchor': 'middle', class: 'st-axis' }); t.textContent = lab; s.append(t); });
    return { s: s, L: L, T: T, pw: pw, ph: ph, step: step, y: function (v) { return T + ph - ph * v / top; }, cx: function (i) { return L + step * (i + 0.5); } };
  }

  var draw = {
    line: function (b) {
      var f = figure(b.title, b.subtitle);
      f.append(legend(b.series));
      var top = nice(Math.max.apply(null, [].concat.apply([], b.series.map(function (s) { return s.values; }))) * 1.08);
      var c = frame(1040, 300, top, b.x, b.title);
      b.series.forEach(function (s) {
        var d = s.values.map(function (v, i) { return (i ? 'L' : 'M') + c.cx(i).toFixed(1) + ' ' + c.y(v).toFixed(1); }).join('');
        c.s.append(svg('path', { d: d, class: 'st-line st-stroke-' + s.tone }));
        s.values.forEach(function (v, i) {
          var g = svg('g', { 'data-tip': s.name + ' · ' + b.x[i] + ': ' + num(v) + ' units' });
          g.append(svg('rect', { x: c.cx(i) - c.step / 2, y: c.T, width: c.step, height: c.ph, class: 'st-hit' }));
          g.append(svg('circle', { cx: c.cx(i), cy: c.y(v), r: 4, class: 'st-dot st-fill-' + s.tone }));
          c.s.append(g);
          if ((s.label || []).indexOf(i) >= 0) {
            var others = b.series.filter(function (o) { return o !== s; }).map(function (o) { return o.values[i]; });
            var above = others.every(function (o) { return v >= o; });
            var t = svg('text', { x: c.cx(i), y: c.y(v) + (above ? -10 : 18), 'text-anchor': 'middle', class: 'st-val' }); t.textContent = num(v); c.s.append(t);
          }
        });
      });
      f.append(c.s);
      return f;
    },
    soldlost: function (b) {
      var f = figure(b.title, b.subtitle);
      f.append(legend([{ name: b.legend[0], tone: 'sold' }, { name: b.legend[1], tone: 'lost' }]));
      var top = nice(Math.max.apply(null, b.sold.map(function (v, i) { return v + b.lost[i]; })) * 1.1);
      var c = frame(520, 290, top, b.x, b.title), w = Math.min(44, c.step * 0.62);
      b.x.forEach(function (m, i) {
        var g = svg('g', { 'data-tip': m + ': ' + num(b.sold[i]) + ' sold, about ' + num(b.lost[i]) + ' lost (' + b.pct[i] + '% of possible sales)' });
        var ys = c.y(b.sold[i]), yl = c.y(b.sold[i] + b.lost[i]);
        g.append(svg('rect', { x: c.cx(i) - w / 2, y: ys, width: w, height: c.T + c.ph - ys, class: 'st-fill-sold' }));
        g.append(svg('rect', { x: c.cx(i) - w / 2, y: yl, width: w, height: Math.max(0, ys - yl - 2), rx: 3, class: 'st-fill-lost' }));
        g.append(svg('rect', { x: c.cx(i) - c.step / 2, y: c.T, width: c.step, height: c.ph, class: 'st-hit' }));
        c.s.append(g);
        var t = svg('text', { x: c.cx(i), y: yl - 7, 'text-anchor': 'middle', class: 'st-val' }); t.textContent = b.pct[i] + '%'; c.s.append(t);
      });
      f.append(c.s);
      return f;
    },
    hbars: function (b) {
      var f = figure(b.title, b.subtitle), ul = node('ul', 'st-hbars');
      b.rows.forEach(function (r) {
        var li = node('li'), head = node('div', 'st-hbar-head');
        head.append(node('span', '', r.label), node('b', '', num(r.value) + (b.suffix || '')));
        var track = node('div', 'st-hbar-track'), bar = node('i', 'st-hbar');
        bar.style.width = Math.min(100, 100 * r.value / b.max) + '%';
        track.append(bar);
        li.append(head, track);
        li.setAttribute('data-tip', r.label + ': ' + num(r.value) + (b.suffix || '') + ' of ' + b.max);
        ul.append(li);
      });
      f.append(ul);
      if (b.note) f.append(node('p', 'st-note', b.note));
      return f;
    },
    bars: function (b) {
      var f = figure(b.title, b.subtitle);
      var top = nice(Math.max.apply(null, b.values) * 1.1), c = frame(520, 270, top, b.x, b.title), w = Math.min(44, c.step * 0.62);
      b.values.forEach(function (v, i) {
        var g = svg('g', { 'data-tip': b.x[i] + ': ' + num(v) });
        g.append(svg('rect', { x: c.cx(i) - w / 2, y: c.y(v), width: w, height: c.T + c.ph - c.y(v), rx: 3, class: 'st-fill-' + b.tone }));
        g.append(svg('rect', { x: c.cx(i) - c.step / 2, y: c.T, width: c.step, height: c.ph, class: 'st-hit' }));
        c.s.append(g);
        var t = svg('text', { x: c.cx(i), y: c.y(v) - 7, 'text-anchor': 'middle', class: 'st-val' }); t.textContent = num(v); c.s.append(t);
      });
      f.append(c.s);
      return f;
    },
    share: function (b) {
      var f = figure(b.title, b.subtitle);
      f.append(legend(b.series));
      var c = frame(520, 270, 100, b.x, b.title, '%'), w = Math.min(44, c.step * 0.62);
      b.x.forEach(function (m, i) {
        var base = 0, g = svg('g', { 'data-tip': m + ': ' + b.series.map(function (s) { return s.name + ' ' + s.values[i] + '%'; }).join(', ') });
        b.series.forEach(function (s) {
          var v = s.values[i]; if (!(v > 0)) return;
          var y1 = c.y(base + v), y0 = c.y(base);
          g.append(svg('rect', { x: c.cx(i) - w / 2, y: y1, width: w, height: Math.max(0, y0 - y1 - (base + v < 99.9 ? 2 : 0)), class: 'st-fill-' + s.tone }));
          base += v;
        });
        g.append(svg('rect', { x: c.cx(i) - c.step / 2, y: c.T, width: c.step, height: c.ph, class: 'st-hit' }));
        c.s.append(g);
      });
      f.append(c.s);
      return f;
    },
    kpis: function (b) {
      var d = node('dl', 'st-kpis');
      b.items.forEach(function (k) {
        var div = node('div'), dd = node('dd');
        if (k.from) { dd.append(node('span', 'st-from', k.from)); dd.append(node('span', 'st-arrow', '→')); }
        dd.append(document.createTextNode(k.value));
        div.append(dd, node('dt', '', k.label));
        d.append(div);
      });
      return d;
    },
    pins: function (b) {
      var f = figure(b.title, b.subtitle);
      f.append(legend([{ name: b.legend[0], tone: 'before' }, { name: b.legend[1], tone: 's1' }]));
      var max = Math.max.apply(null, [].concat.apply([], b.groups.map(function (g) { return g.rows.map(function (r) { return r.a; }); }))) || 1;
      b.groups.forEach(function (g) {
        f.append(node('h4', 'st-pins-title', g.title));
        var ul = node('ul', 'st-pins');
        g.rows.forEach(function (r) {
          var li = node('li'), bars = node('span', 'st-pin-bars'), a = node('i', 'st-pin-a'), bb = node('i', 'st-pin-b');
          a.style.width = (100 * r.a / max) + '%'; bb.style.width = (100 * r.b / max) + '%';
          bars.append(a); if (r.b > 0) bars.append(bb);
          li.append(node('span', 'st-pin', r.pin), bars, node('span', 'st-pin-v', num(r.a) + ' → ' + num(r.b)));
          if (g.change) li.append(node('span', 'st-pin-c', (r.a ? Math.round(100 * (r.b - r.a) / r.a) : 0) + '%'));
          li.setAttribute('data-tip', r.pin + ': ' + num(r.a) + ' units in ' + b.legend[0] + ', ' + num(r.b) + ' in ' + b.legend[1]);
          ul.append(li);
        });
        f.append(ul);
      });
      if (b.note) f.append(node('p', 'st-note', b.note));
      return f;
    },
    callout: function (b) {
      var d = node('div', 'st-callout'), first = rich(node('p'), '');
      first.append(node('b', '', b.title + ' '));
      var paras = [].concat(b.text || []);
      rich(first, paras[0] || '');
      d.append(first);
      paras.slice(1).forEach(function (t) { d.append(rich(node('p'), t)); });
      return d;
    },
    text: function (b) { return rich(node('p', 'st-text'), b.text); },
    actions: function (b) {
      var ol = node('ol', 'st-actions');
      b.items.forEach(function (a) {
        var li = node('li'), p = node('p');
        p.append(node('b', '', a.title + ' '), document.createTextNode(a.text));
        li.append(p);
        ol.append(li);
      });
      return ol;
    },
    table: function (b) {
      var d = node('details', 'st-table'), s = node('summary', '', b.title || 'Figures as a table');
      var wrap = node('div', 'table-wrap'), t = node('table', 'dtable'), tr = node('tr');
      b.columns.forEach(function (c, i) { var th = node('th', i ? 'n' : '', c); th.scope = 'col'; tr.append(th); });
      var thead = node('thead'); thead.append(tr);
      var tbody = node('tbody');
      b.rows.forEach(function (r) { var row = node('tr'); r.forEach(function (v, i) { row.append(node('td', i ? 'n' : '', num(v))); }); tbody.append(row); });
      t.append(thead, tbody); wrap.append(t); d.append(s, wrap);
      return d;
    },
    grid: function (b) {
      var g = node('div', 'st-cols');
      b.blocks.forEach(function (x) { var el = block(x); if (el) g.append(el); });
      return g;
    }
  };
  function block(b) { return draw[b && b.type] ? draw[b.type](b) : null; }

  function render(story) {
    box.replaceChildren();
    var head = node('div', 'st-head');
    head.append(node('h2', 'st-title', story.title));
    if (story.intro) head.append(rich(node('p', 'st-intro'), story.intro));
    if (story.note) head.append(node('p', 'st-note', story.note));
    box.append(head);
    (story.sections || []).forEach(function (sec) {
      var s = node('section', 'st-sec');
      if (sec.heading) s.append(node('h3', 'st-h', sec.heading));
      if (sec.text) s.append(rich(node('p', 'st-text'), sec.text));
      (sec.blocks || []).forEach(function (b) { var el = block(b); if (el) s.append(el); });
      box.append(s);
    });
    bindTips(box);
    box.hidden = false;
    if (status) status.hidden = true;
  }
  function say(text) { box.hidden = true; if (status) { status.textContent = text; status.hidden = false; } }

  function load() {
    if (state.loaded || state.loading || typeof APRA_SESSION === 'undefined') return;
    state.loading = true;
    APRA_SESSION.fetch(API)
      .then(function (r) { if (r.status === 404) return null; if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        state.loaded = true;
        if (d && Array.isArray(d.sections)) render(d);
        else say('No insights for your organization yet.');
      })
      .catch(function () { say('Insights couldn’t be loaded right now. Try again in a moment.'); })
      .then(function () { state.loading = false; });
  }
  window.loadInsightsStory = load;
  // Load when AI Insights opens (or is the saved panel on reload).
  document.querySelectorAll('.dnav li').forEach(function (li) {
    if (li.title === 'AI Insights') li.addEventListener('click', function () { setTimeout(load, 0); });
  });
  try { if (localStorage.getItem('apra_dashboard_panel') === 'AI Insights') setTimeout(load, 0); } catch (e) { /* storage off */ }
})();
