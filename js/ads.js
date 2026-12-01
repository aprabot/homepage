/* Dashboard Ads: campaign planning, product catalog, and account connections. */
(function () {
  'use strict';

  var CAMPAIGNS_API = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/amplify-campaigns';
  var OAUTH_API      = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/amplify-oauth';


  function apiFetch(url, opts) {
    return APRA_SESSION.fetch(url, opts).then(function (r) {
      return r.json().then(function (body) { return { ok: r.ok, status: r.status, body: body }; });
    });
  }

  function escHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

  var shopifyStatusCache = null;
  async function loadAccountConnections() {
    var res = await apiFetch(OAUTH_API + '/status', {cache:'no-store', signal:AbortSignal.timeout(12000)});
    if (!res.ok) throw new Error('Could not load account connections.');
    shopifyStatusCache = res.body.shopify?.status === 'connected';
    shopifyCatalogState.shop = res.body.shopify?.external_account_id || null;
    return res.body;
  }

  function fetchShopifyStatus() {
    return shopifyStatusCache === null
      ? loadAccountConnections().then(function () { return shopifyStatusCache; })
      : Promise.resolve(shopifyStatusCache);
  }

  function loadProducts() {
    loadShopifyCatalog();
    loadManualCatalog();
  }

  // Shown immediately once Shopify is connected — the real, live catalog,
  // no per-SKU action needed. Separate from the forecast-SKU table below
  // it: there's no reliable automatic match between the two (different
  // systems, no shared identifier), so this is a plain read-only view of
  // what's actually in the store, not an attempt to merge the two.
  function ampThumbOrPlaceholder(imageUrl) {
    if (/^https:\/\//i.test(imageUrl || '')) return '<img class="amp-sku-thumb" src="' + escHtml(imageUrl) + '">';
    return '<span class="amp-thumb-placeholder"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" width="16" height="16">' +
      '<path d="M21 8l-9-5-9 5 9 5 9-5Z" stroke-linejoin="round"/><path d="M3 8v8l9 5 9-5V8M12 13v8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';
  }

  function ampInventoryPillClass(n) {
    if (n == null) return '';
    if (n <= 0) return 'pill risk';
    if (n < 10) return 'pill warn';
    return 'pill ok';
  }

  // Full catalog lives client-side once fetched — search/sort are purely
  // local filters over it, no new backend calls needed for either.
  var shopifyCatalogState = { products: [], salesCurrency: null, salesWindowDays: null,
    search: '', sortKey: null, sortDir: 1, filter: 'all', open: {}, syncedAt: null, shop: null };
  var shopifyPollTimer = null;

  function shopifyProductSortValue(p, key) {
    if (key === 'product') return (p.title || '').toLowerCase();
    var sum = 0;
    (p.variants || []).forEach(function (v) {
      if (key === 'inventory') sum += v.inventory_on_hand || 0;
      if (key === 'sold') sum += v.units_sold_60d || 0;
      if (key === 'revenue') sum += v.revenue_60d || 0;
    });
    return sum;
  }

  function shopifyProductMatchesSearch(p, term) {
    if (!term) return true;
    term = term.toLowerCase();
    if ((p.title || '').toLowerCase().indexOf(term) !== -1) return true;
    return (p.variants || []).some(function (v) {
      return ((v.title || '').toLowerCase().indexOf(term) !== -1) ||
        ((v.sku || '').toLowerCase().indexOf(term) !== -1);
    });
  }

  // Loading state for the Shopify catalog: skeleton rows and a spinner
  // instead of the "connect Shopify" empty message, which used to show
  // while the data was simply still on its way.
  var shopifySlowTimer = null;
  function setShopifyLoading(on, text) {
    var box = document.getElementById('amp-shopify-loading');
    if (!box) return;
    var slow = document.getElementById('amp-shopify-loading-slow');
    if (text) document.getElementById('amp-shopify-loading-text').textContent = text;
    box.hidden = !on;
    box.setAttribute('aria-busy', on ? 'true' : 'false');
    if (!on) { clearTimeout(shopifySlowTimer); shopifySlowTimer = null; slow.hidden = true; return; }
    if (shopifySlowTimer) return;   // already loading: keep the slow-loading timer running
    slow.hidden = true;
    ['amp-shopify-catalog-empty', 'amp-shopify-catalog-table', 'amp-catalog-kpis', 'amp-shopify-toolbar'].forEach(function (id) {
      var el = document.getElementById(id); if (el) el.style.display = 'none';
    });
    shopifySlowTimer = setTimeout(function () { slow.hidden = false; }, 8000);
  }
  function setShopifyEmptyMessage(text) {
    var el = document.getElementById('amp-shopify-catalog-empty-text');
    if (el) el.textContent = text;
  }

  function setShopifyRefreshSpinning(spinning) {
    var btn = document.getElementById('amp-shopify-refresh-btn');
    if (!btn) return;
    btn.disabled = spinning;
    btn.innerHTML = spinning ? '<span class="amp-spinner"></span>Syncing…' : 'Refresh';
  }

  // ---- Shopify catalog: one row per product with its stock status, the
  // variants tucked under a toggle, filters for the products that need
  // attention, how old the data is, and a link to the product in Shopify.
  var LOW_STOCK = 10;
  function productStock(p) {
    var vs = p.variants || [], known = vs.filter(function (v) { return v.inventory_on_hand != null; });
    var total = known.reduce(function (t, v) { return t + v.inventory_on_hand; }, 0);
    var state = !known.length ? 'unknown'
      : known.every(function (v) { return v.inventory_on_hand <= 0; }) ? 'out'
      : known.some(function (v) { return v.inventory_on_hand < LOW_STOCK; }) ? 'low' : 'ok';
    return { total: known.length ? total : null, state: state };
  }
  var STOCK_TEXT = { ok: 'In stock', low: 'Low stock', out: 'Out of stock', unknown: 'Not tracked' };
  function stockPill(state) {
    var el = document.createElement('span');
    el.className = 'prod-stock'; el.dataset.state = state; el.textContent = STOCK_TEXT[state];
    return el;
  }
  function renderShopifySynced(status) {
    var el = document.getElementById('amp-shopify-synced');
    if (!el) return;
    var at = shopifyCatalogState.syncedAt ? new Date(shopifyCatalogState.syncedAt) : null;
    el.className = '';
    if (status === 'syncing') { el.textContent = 'Syncing with Shopify…'; return; }
    if (!at || isNaN(at)) { el.textContent = ''; return; }
    var days = Math.floor((Date.now() - at.getTime()) / 86400000);
    el.textContent = 'Synced ' + at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' · ' +
      (days <= 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago');
    el.title = at.toLocaleString();
    if (days >= 3) el.className = 'is-stale';
  }
  function shopifyAdminUrl(p) {
    var shop = shopifyCatalogState.shop;
    return shop && p.id ? 'https://' + shop + '/admin/products/' + encodeURIComponent(p.id) : null;
  }
  function renderShopifyFilters(counts) {
    var box = document.getElementById('amp-shopify-filters');
    if (!box) return;
    box.replaceChildren();
    [['all', 'All'], ['ok', 'In stock'], ['low', 'Low stock'], ['out', 'Out of stock']].forEach(function (f) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'prod-chip'; b.dataset.filter = f[0];
      b.setAttribute('aria-pressed', shopifyCatalogState.filter === f[0] ? 'true' : 'false');
      b.append(document.createTextNode(f[1] + ' '));
      var n = document.createElement('span'); n.textContent = counts[f[0]] || 0; b.append(n);
      b.onclick = function () { shopifyCatalogState.filter = f[0]; renderShopifyCatalog(); };
      box.append(b);
    });
  }

  function renderShopifyCatalog() {
    var st = shopifyCatalogState, products = st.products;
    var empty = document.getElementById('amp-shopify-catalog-empty');
    var table = document.getElementById('amp-shopify-catalog-table');
    var tbody = document.getElementById('amp-shopify-catalog-body');
    var unitsCol = document.getElementById('amp-shopify-units-col');
    var revenueCol = document.getElementById('amp-shopify-revenue-col');
    var kpis = document.getElementById('amp-catalog-kpis');
    var toolbar = document.getElementById('amp-shopify-toolbar');
    var storeEl = document.getElementById('amp-shopify-store');
    if (storeEl) storeEl.textContent = st.shop || '';
    if (!products || !products.length) {
      empty.style.display = ''; table.style.display = 'none'; kpis.style.display = 'none'; toolbar.style.display = 'none';
      return;
    }
    empty.style.display = 'none'; table.style.display = ''; toolbar.style.display = '';

    // Sales columns only when the store's connection includes orders.
    var hasSales = products.some(function (p) { return (p.variants || []).some(function (v) { return 'units_sold_60d' in v; }); });
    var days = st.salesWindowDays || 60;
    unitsCol.style.display = revenueCol.style.display = hasSales ? '' : 'none';
    if (hasSales) { unitsCol.firstChild.nodeValue = 'Sold (' + days + 'd)'; revenueCol.firstChild.nodeValue = 'Revenue (' + days + 'd)'; }

    // Summary reflects the whole catalog, not the filtered view.
    var counts = { all: products.length, ok: 0, low: 0, out: 0, unknown: 0 };
    var totalStock = 0, stockKnown = true, sold = 0, revenue = 0, salesKnown = true, variants = 0;
    products.forEach(function (p) {
      var ps = productStock(p);
      counts[ps.state]++;
      if (ps.total == null) stockKnown = false; else totalStock += ps.total;
      (p.variants || []).forEach(function (v) {
        variants++;
        if (v.units_sold_60d == null || v.revenue_60d == null) salesKnown = false;
        sold += v.units_sold_60d || 0; revenue += v.revenue_60d || 0;
      });
    });
    kpis.style.display = '';
    document.getElementById('amp-kpi-products').textContent = products.length.toLocaleString('en-IN');
    document.getElementById('amp-kpi-variants').textContent = variants + (variants === 1 ? ' variant' : ' variants');
    document.getElementById('amp-kpi-stock').textContent = stockKnown ? totalStock.toLocaleString('en-IN') : '—';
    document.getElementById('amp-kpi-low').textContent = counts.low;
    document.getElementById('amp-kpi-out').textContent = counts.out;
    document.getElementById('amp-kpi-sold-card').style.display = hasSales ? '' : 'none';
    document.getElementById('amp-kpi-revenue-card').style.display = hasSales ? '' : 'none';
    if (hasSales) {
      document.getElementById('amp-kpi-sold').textContent = salesKnown ? sold.toLocaleString('en-IN') : '—';
      document.getElementById('amp-kpi-sold-note').textContent = 'last ' + days + ' days';
      document.getElementById('amp-kpi-revenue').textContent = salesKnown
        ? revenue.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + (st.salesCurrency || '') : '—';
    }
    renderShopifyFilters(counts);

    document.querySelectorAll('#amp-shopify-catalog-table .amp-sortable').forEach(function (th) {
      th.querySelectorAll('.amp-sort-arrow').forEach(function (a) { a.remove(); });
      th.setAttribute('aria-sort', th.dataset.sortKey === st.sortKey ? (st.sortDir === 1 ? 'ascending' : 'descending') : 'none');
      if (th.dataset.sortKey === st.sortKey) {
        var arrow = document.createElement('span');
        arrow.className = 'amp-sort-arrow'; arrow.textContent = st.sortDir === 1 ? '▲' : '▼';
        th.appendChild(arrow);
      }
    });

    var visible = products.filter(function (p) {
      return shopifyProductMatchesSearch(p, st.search) && (st.filter === 'all' || productStock(p).state === st.filter);
    });
    if (st.sortKey) {
      var key = st.sortKey, dir = st.sortDir;
      visible = visible.slice().sort(function (a, b) {
        var av = shopifyProductSortValue(a, key), bv = shopifyProductSortValue(b, key);
        return av < bv ? -dir : av > bv ? dir : 0;
      });
    }

    tbody.replaceChildren();
    var cols = hasSales ? 7 : 5;
    if (!visible.length) {
      var tr0 = document.createElement('tr'), td0 = document.createElement('td');
      td0.colSpan = cols; td0.className = 'prod-none';
      td0.textContent = st.search ? 'No products match “' + st.search + '”.' : 'No products in this group.';
      tr0.append(td0); tbody.append(tr0);
      return;
    }
    function td(row, cls, content) {
      var c = document.createElement('td'); if (cls) c.className = cls;
      if (content instanceof Node) c.append(content); else if (content != null) c.textContent = content;
      row.append(c); return c;
    }
    function salesCells(row, list) {
      if (!hasSales) return;
      var u = 0, r = 0, ok = true;
      list.forEach(function (v) { if (v.units_sold_60d == null) ok = false; u += v.units_sold_60d || 0; r += v.revenue_60d || 0; });
      td(row, 'num', ok ? u.toLocaleString('en-IN') : '—');
      td(row, 'num', ok ? r.toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + (st.salesCurrency || '') : '—');
    }
    visible.forEach(function (p) {
      var vs = p.variants || [], multi = vs.length > 1, ps = productStock(p), isOpen = !!st.open[p.id];
      var row = document.createElement('tr');
      row.className = 'prod-row';
      var name = document.createElement('div'); name.className = 'prod-name';
      name.insertAdjacentHTML('beforeend', ampThumbOrPlaceholder(p.image_url));
      var txt = document.createElement('div');
      var title = document.createElement('span'); title.className = 'prod-title'; title.textContent = p.title; txt.append(title);
      if (multi) {
        var tg = document.createElement('button');
        tg.type = 'button'; tg.className = 'prod-toggle';
        tg.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        tg.textContent = (isOpen ? '▾ ' : '▸ ') + vs.length + ' variants';
        tg.onclick = function () { st.open[p.id] = !st.open[p.id]; renderShopifyCatalog(); };
        txt.append(tg);
      } else if (vs[0] && vs[0].title && vs[0].title !== 'Default Title') {
        var vt = document.createElement('span'); vt.className = 'prod-sub'; vt.textContent = vs[0].title; txt.append(vt);
      }
      name.append(txt);
      td(row, '', name);
      td(row, '', stockPill(ps.state));
      var withSku = vs.filter(function (v) { return v.sku; }).length;
      td(row, 'mono', !multi ? (vs[0] && vs[0].sku) || '—' : !withSku ? '—' : withSku === vs.length ? withSku + ' SKUs' : withSku + ' of ' + vs.length + ' SKUs');
      td(row, 'num prod-onhand', ps.total == null ? '—' : ps.total.toLocaleString('en-IN'));
      salesCells(row, vs);
      var url = shopifyAdminUrl(p), lc = td(row, 'camp-acts');
      if (url) {
        var a = document.createElement('a');
        a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.className = 'camp-btn prod-open';
        a.textContent = 'Shopify ↗'; a.setAttribute('aria-label', 'Open ' + p.title + ' in Shopify');
        lc.append(a);
      }
      tbody.append(row);
      if (multi && isOpen) vs.forEach(function (v) {
        var vr = document.createElement('tr'); vr.className = 'prod-variant';
        var vn = document.createElement('span'); vn.className = 'prod-vname';
        vn.textContent = v.title && v.title !== 'Default Title' ? v.title : 'Default';
        td(vr, '', vn);
        td(vr, '', v.inventory_on_hand == null ? '' : stockPill(v.inventory_on_hand <= 0 ? 'out' : v.inventory_on_hand < LOW_STOCK ? 'low' : 'ok'));
        td(vr, 'mono', v.sku || '—');
        td(vr, 'num', v.inventory_on_hand == null ? '—' : v.inventory_on_hand.toLocaleString('en-IN'));
        salesCells(vr, [v]);
        td(vr, '', '');
        tbody.append(vr);
      });
    });
  }


  function pollShopifyCatalog() {
    if (shopifyPollTimer) return; // already polling
    shopifyPollTimer = setTimeout(function () {
      shopifyPollTimer = null;
      loadShopifyCatalog();
    }, 2500);
  }

  function loadShopifyCatalog() {
    // Skeleton only while nothing is on screen yet; a refresh of a loaded
    // catalog keeps the products visible and spins the Refresh button.
    if (!shopifyCatalogState.products.length) setShopifyLoading(true, 'Loading your Shopify catalog…');
    fetchShopifyStatus().then(function (connected) {
      if (!connected) {
        setShopifyLoading(false);
        shopifyCatalogState.products = [];
        setShopifyRefreshSpinning(false);
        setShopifyEmptyMessage('Connect Shopify in Integrations to see the catalog and inventory.');
        renderShopifyCatalog();
        return;
      }
      return apiFetch(CAMPAIGNS_API + '/shopify-products').then(function (res) {
        if (!res.ok) throw new Error();
        shopifyCatalogState.products = res.body.products || [];
        shopifyCatalogState.salesCurrency = res.body.sales_currency || null;
        shopifyCatalogState.salesWindowDays = res.body.sales_window_days || null;
        shopifyCatalogState.syncedAt = res.body.last_synced_at || null;
        renderShopifySynced(res.body.status);
        if (res.body.status === 'syncing') {
          setShopifyRefreshSpinning(true);
          if (!shopifyCatalogState.products.length) {
            setShopifyLoading(true, 'Syncing your Shopify catalog for the first time. This can take a minute for a large store…');
          } else {
            setShopifyLoading(false);
            renderShopifyCatalog();
          }
          pollShopifyCatalog();
        } else {
          setShopifyLoading(false);
          setShopifyRefreshSpinning(false);
          setShopifyEmptyMessage(res.body.status === 'failed' ? 'Shopify sync failed. Try Refresh.' : 'No Shopify products have synced yet.');
          renderShopifyCatalog();
        }
      });
    }).catch(function () {
      setShopifyLoading(false);
      setShopifyRefreshSpinning(false);
      setShopifyEmptyMessage('Could not load the Shopify catalog. Try Refresh.');
      renderShopifyCatalog();
    });
  }

  function refreshShopifyCatalog() {
    setShopifyRefreshSpinning(true);
    apiFetch(CAMPAIGNS_API + '/shopify-products/sync', { method: 'POST' }).then(function (res) {
      if (!res.ok && res.status !== 409) {
        setShopifyRefreshSpinning(false);
        alert(res.body.error || 'Could not start a refresh');
        return;
      }
      pollShopifyCatalog();
    });
  }

  // Manual catalog — a plain, admin-maintained list fully independent of
  // Shopify and of forecast SKUs (for products Shopify doesn't have, or
  // orgs with no Shopify connection at all).
  function renderManualCatalog(items) {
    var empty = document.getElementById('amp-manual-catalog-empty');
    var table = document.getElementById('amp-manual-catalog-table');
    var tbody = document.getElementById('amp-manual-catalog-body');
    if (!items.length) { empty.style.display = ''; table.style.display = 'none'; return; }
    empty.style.display = 'none';
    table.style.display = '';
    tbody.innerHTML = '';
    items.forEach(function (item) {
      var tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + ampThumbOrPlaceholder(item.image_url) + escHtml(item.name) + '</td>' +
        '<td class="amp-row-actions"></td>';
      var actionsTd = tr.querySelector('.amp-row-actions');
      var editBtn = document.createElement('button');
      editBtn.className = 'dbtn'; editBtn.textContent = 'Edit';
      editBtn.onclick = function () { editManualCatalogItem(item); };
      actionsTd.appendChild(editBtn);
      var delBtn = document.createElement('button');
      delBtn.className = 'dbtn'; delBtn.textContent = 'Delete';
      delBtn.onclick = function () { deleteManualCatalogItem(item); };
      actionsTd.appendChild(delBtn);
      tbody.appendChild(tr);
    });
  }

  function loadManualCatalog() {
    apiFetch(CAMPAIGNS_API + '/manual-catalog').then(function (res) {
      if (!res.ok) throw new Error();
      var items = Object.values(res.body);
      document.querySelector('#amp-manual-catalog-empty p').textContent = 'No manually added products yet.';
      items.sort(function (a, b) { return (a.created_at || '').localeCompare(b.created_at || ''); });
      renderManualCatalog(items);
    }).catch(function () {
      renderManualCatalog([]);
      document.querySelector('#amp-manual-catalog-empty p').textContent = 'Could not load the manual catalog.';
    });
  }

  function addManualCatalogItem() {
    var name = window.prompt('Product name:');
    if (name === null || !name.trim()) return;
    var imageUrl = window.prompt('Image URL (must start with https://, leave blank for none):', '');
    if (imageUrl === null) return;
    apiFetch(CAMPAIGNS_API + '/manual-catalog', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), image_url: imageUrl }),
    }).then(function (res) {
      if (!res.ok) { alert(res.body.error || 'Could not add product'); return; }
      loadManualCatalog();
    });
  }

  function editManualCatalogItem(item) {
    var name = window.prompt('Product name:', item.name || '');
    if (name === null || !name.trim()) return;
    var imageUrl = window.prompt('Image URL (must start with https://, leave blank for none):', item.image_url || '');
    if (imageUrl === null) return;
    apiFetch(CAMPAIGNS_API + '/manual-catalog/' + item.id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), image_url: imageUrl }),
    }).then(function (res) {
      if (!res.ok) { alert(res.body.error || 'Could not save product'); return; }
      loadManualCatalog();
    });
  }

  function deleteManualCatalogItem(item) {
    if (!confirm('Delete "' + item.name + '" from the manual catalog?')) return;
    apiFetch(CAMPAIGNS_API + '/manual-catalog/' + item.id, { method: 'DELETE' }).then(function (res) {
      if (!res.ok) { alert(res.body.error || 'Could not delete product'); return; }
      loadManualCatalog();
    });
  }

  // ---- Connection details on the Integrations cards: which account, when
  // and by whom it was connected (or disconnected), and what access it has.
  // Only what the connection service reports is shown; nothing is guessed.
  var ACCESS_TEXT = {
    read_products: 'products', read_inventory: 'inventory', read_orders: 'orders',
    ads_management: 'manage ads', 'https://www.googleapis.com/auth/adwords': 'manage Google Ads campaigns',
  };
  function accessText(platform, scope) {
    if (!scope) return '';
    var parts = String(scope).split(/[,\s]+/).filter(Boolean).map(function (x) { return ACCESS_TEXT[x] || x; });
    if (platform === 'shopify') return 'Read-only: ' + parts.join(', ');
    return parts.join(', ').replace(/^./, function (c) { return c.toUpperCase(); });
  }
  function whenText(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return '';
    var days = Math.floor((Date.now() - d.getTime()) / 86400000);
    var ago = days <= 0 ? 'today' : days === 1 ? 'yesterday' : days < 60 ? days + ' days ago'
      : Math.round(days / 30) + ' months ago';
    return [d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' +
      d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }), ago.charAt(0).toUpperCase() + ago.slice(1)];
  }
  function addWhen(add, label, iso) { var w = whenText(iso); if (w) add(label, w[0], w[1]); }
  function renderConnectionDetails(card, platform, s) {
    if (!card.closest('#integrationsPanel')) return;   // the Getting Started card stays compact
    var dl = card.querySelector('.amp-conn-meta');
    if (!dl) {
      dl = document.createElement('dl');
      dl.className = 'amp-conn-meta';
      card.insertBefore(dl, card.querySelector('.row'));
    }
    dl.replaceChildren();
    function add(label, value, note) {
      if (!value) return;
      var row = document.createElement('div');
      var dt = document.createElement('dt'); dt.textContent = label;
      var dd = document.createElement('dd'); dd.textContent = value;
      if (note) { var sm = document.createElement('small'); sm.textContent = note; dd.append(sm); }
      row.append(dt, dd); dl.append(row);
    }
    var det = s.account_details || {};
    var accountId = s.external_account_id;
    if (s.status === 'connected') {
      if (platform === 'shopify') {
        add('Store', s.account_name || accountId, s.account_name ? accountId : '');
        if (det.domain && det.domain !== accountId) add('Website', det.domain);
        add('Plan', det.plan);
        add('Region', [det.country, det.currency, det.timezone].filter(Boolean).join(' · '));
      } else {
        add('Account', s.account_name || accountId || 'Not shown yet',
          s.account_name || accountId ? '' : 'Account details appear once ' + (platform === 'google' ? 'Google Ads' : 'Meta') + ' API access is approved.');
      }
      addWhen(add, 'Connected', s.connected_at);
      add('Connected by', s.connected_by);
      add('Access', accessText(platform, s.access));
    } else if (s.status === 'revoked') {
      add(platform === 'shopify' ? 'Store' : 'Account', s.account_name || accountId);
      addWhen(add, 'Disconnected', s.revoked_at);
      add('Disconnected by', s.revoked_by);
      addWhen(add, 'First connected', s.connected_at);
    }
    dl.hidden = !dl.children.length;
  }

  function renderConnectAccounts(status) {
    // querySelectorAll, not getElementById — the same platform's connect
    // card can appear more than once (Integrations & Settings, and the
    // Getting Started panel's Shopify CTA), and both must stay in sync
    // from this one status fetch.
    ['meta', 'google', 'shopify'].forEach(function (platform) {
      document.querySelectorAll('.amp-connect-card[data-platform="' + platform + '"]').forEach(function (card) {
        var s = status[platform] || { status: 'not_connected' };
        var badge = card.querySelector('.amp-conn-status');
        var btn = card.querySelector('.amp-conn-btn');
        var shopInput = card.querySelector('.amp-shop-input');
        btn.disabled = false;
        card.dataset.state = s.status === 'connected' || s.status === 'revoked' ? s.status : 'not_connected';
        if (s.status === 'connected') {
          badge.textContent = card.closest('#integrationsPanel') ? 'Connected'
            : 'Connected' + (s.external_account_id ? ' — ' + s.external_account_id : '');
          badge.className = 'pill ok amp-conn-status';
          btn.textContent = 'Disconnect';
          btn.onclick = function () { disconnectPlatform(platform); };
          if (shopInput) shopInput.style.display = 'none';
        } else {
          badge.textContent = s.status === 'revoked' ? 'Disconnected' : 'Not connected';
          badge.className = (s.status === 'revoked' ? 'pill warn' : 'pill risk') + ' amp-conn-status';
          btn.textContent = s.status === 'revoked' ? 'Reconnect' : 'Connect';
          btn.onclick = function () {
            // Shopify has no fixed authorize URL — it's per-shop — so the
            // admin has to tell us the shop domain before Connect means
            // anything; Meta/Google need nothing extra.
            var shop = shopInput ? shopInput.value.trim() : undefined;
            if (shopInput && !shop) { shopInput.focus(); return; }
            connectPlatform(platform, shop);
          };
          if (shopInput) shopInput.style.display = '';
        }
        renderConnectionDetails(card, platform, s);
      });
    });
    var summary = document.getElementById('integ-summary');
    if (summary) {
      var n = ['meta', 'google', 'shopify'].filter(function (p) { return (status[p] || {}).status === 'connected'; }).length;
      summary.textContent = n + ' of 3 connected';
      summary.hidden = false;
    }
  }

  // Loading state on the Integrations cards: a "Checking…" badge with a
  // spinner and placeholder detail lines, a hint if it's slow, and a Retry
  // on failure. Separate from #ads-integration-status, which carries the
  // "connection completed / failed" message after an OAuth round trip.
  var integSlowTimer = null;
  function integrationNote() {
    var el = document.getElementById('ads-integration-load');
    if (!el) {
      var status = document.getElementById('ads-integration-status');
      if (!status) return null;
      el = document.createElement('p');
      el.id = 'ads-integration-load'; el.className = 'integ-load'; el.setAttribute('role', 'status'); el.hidden = true;
      status.after(el);
    }
    return el;
  }
  function setIntegrationsLoading(on) {
    var note = integrationNote();
    clearTimeout(integSlowTimer);
    if (note && on) { note.hidden = true; note.replaceChildren(); }
    document.querySelectorAll('#integrationsPanel .amp-connect-card').forEach(function (card) {
      card.classList.toggle('is-loading', on);
      card.setAttribute('aria-busy', on ? 'true' : 'false');
      if (!on) return;
      card.dataset.state = 'checking';
      var badge = card.querySelector('.amp-conn-status'), btn = card.querySelector('.amp-conn-btn');
      badge.className = 'pill amp-conn-status integ-checking';
      badge.innerHTML = '<span class="amp-spinner"></span>Checking…';
      btn.disabled = true;
      var dl = card.querySelector('.amp-conn-meta');
      if (!dl) {
        dl = document.createElement('dl'); dl.className = 'amp-conn-meta';
        card.insertBefore(dl, card.querySelector('.row'));
      }
      dl.hidden = false;
      dl.innerHTML = '<div class="integ-skel"><span class="skel-line"></span></div><div class="integ-skel"><span class="skel-line"></span></div><div class="integ-skel"><span class="skel-line"></span></div>';
    });
    if (on && note) integSlowTimer = setTimeout(function () {
      note.textContent = 'Still checking your connections…'; note.className = 'integ-load'; note.hidden = false;
    }, 8000);
  }
  function loadConnectAccounts() {
    setIntegrationsLoading(true);
    return loadAccountConnections().then(function (status) {
      setIntegrationsLoading(false);
      var note = integrationNote(); if (note) note.hidden = true;
      renderConnectAccounts(status);
    }).catch(function () {
      setIntegrationsLoading(false);
      document.querySelectorAll('#integrationsPanel .amp-connect-card').forEach(function (card) {
        var badge = card.querySelector('.amp-conn-status');
        badge.className = 'pill amp-conn-status'; badge.textContent = 'Unknown';
        card.dataset.state = 'unknown';
        var dl = card.querySelector('.amp-conn-meta'); if (dl) dl.hidden = true;
      });
      var summary = document.getElementById('integ-summary'); if (summary) summary.hidden = true;
      var note = integrationNote();
      if (!note) return;
      note.className = 'integ-load is-error';
      note.textContent = 'Couldn’t load your connections. ';
      var retry = document.createElement('button');
      retry.type = 'button'; retry.className = 'camp-btn'; retry.textContent = 'Retry';
      retry.onclick = function () { loadConnectAccounts(); };
      note.append(retry);
      note.hidden = false;
    });
  }

  async function getAuthorizationUrl(platform, shop) {
    var url = OAUTH_API + '/' + platform + '/start';
    if (shop) url += '?shop=' + encodeURIComponent(shop);
    var res = await apiFetch(url);
    if (!res.ok || !res.body.authorize_url) {
      throw new Error(res.body.error || 'Could not start the connection.');
    }
    return res.body.authorize_url;
  }

  function connectPlatform(platform, shop) {
    getAuthorizationUrl(platform, shop).then(function (url) {
      window.location.href = url;
    }).catch(function (error) { alert(error.message); });
  }

  window.APRA_COMMERCE = {
    shopifyStatus: async function () {
      var connections = await loadAccountConnections();
      var shopify = connections.shopify;
      if (!shopify || !['connected', 'revoked', 'not_connected'].includes(shopify.status)) {
        throw new Error('Unexpected Shopify status.');
      }
      return shopify;
    },
    authorize: getAuthorizationUrl,
  };

  function disconnectPlatform(platform) {
    if (!confirm('Disconnect this ' + platform + ' account? Reconnect to resume syncing account data.')) return;
    apiFetch(OAUTH_API + '/' + platform + '/disconnect', { method: 'POST' }).then(function () {
      shopifyStatusCache = null; // re-check on next Products panel visit
      loadConnectAccounts();
    });
  }

  var PLANS_API = CAMPAIGNS_API + '?view=plans';
  var planForm = document.getElementById('ads-plan-form');
  var planStatus = document.getElementById('ads-plan-status');
  var planError = document.getElementById('ads-plan-error');
  var scopeLines = document.getElementById('ads-scope-lines');
  var currentPlan = null;
  // What the last plan list said about this user and the org's Google Ads
  // test account; decides which launch buttons the form shows.
  var plansMeta = { can_edit: false, google_ads: {} };
  var GOOGLE_G = '<svg class="camp-g" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z"/></svg>';
  function launchButton(id, type, label) {
    var b = document.createElement('button');
    b.type = type; b.id = id; b.className = 'dbtn camp-launch-btn'; b.hidden = true;
    b.innerHTML = GOOGLE_G + '<span></span>';
    b.querySelector('span').textContent = label;
    return b;
  }
  // Draft form: commit and launch in one go. Committed plan: launch it.
  var commitPlanBtn = document.getElementById('ads-commit-plan');
  var commitLaunchBtn = launchButton('ads-commit-launch-plan', 'submit', 'Commit & launch to Google');
  commitLaunchBtn.value = 'commit_launch';
  var launchNowBtn = launchButton('ads-launch-plan', 'button', 'Launch to Google');
  commitPlanBtn.after(commitLaunchBtn, launchNowBtn);

  // ---- Google ad group and ad (responsive search ad). Built here rather
  // than in index.html; shown only for Google plans. Limits match Google's
  // and the server's (_ad_fields in amplify-campaigns).
  var AD_LIMITS = { headlines: [3, 15, 30], descriptions: [2, 4, 90], keywords: [1, 200, 80] };
  var adBox = document.createElement('div');
  adBox.id = 'ads-ad-section';
  adBox.innerHTML =
    '<h3 class="camp-sec">Ad group and ad</h3>' +
    '<p class="dsubtle camp-help">What Google shows and when. Launch creates one ad group with these keywords and one responsive search ad. ' +
    'Google mixes the headlines and descriptions to find what works.</p>' +
    '<div class="ads-fields camp-grid-3">' +
      '<label>Ad group name<input name="ad_group_name" maxlength="120" placeholder="Ad group 1"><small>Optional. Defaults to the campaign code.</small></label>' +
      '<label>Final URL<input name="ad_final_url" type="url" maxlength="2048" placeholder="https://yourstore.com/products/…"><small>The page people land on.</small></label>' +
      '<label>Max CPC bid (₹)<input name="ad_max_cpc" type="number" min="1" step="1" placeholder="20"><small>Most you pay per click.</small></label>' +
    '</div>' +
    '<div class="ads-fields camp-grid-ad">' +
      '<label>Keywords<textarea name="ad_keywords" rows="7" placeholder="ai demand planning&#10;demand forecasting software"></textarea><small data-count="keywords"></small></label>' +
      '<div class="camp-ad-col">' +
        '<label>Match type<select name="ad_match_type">' +
          '<option value="BROAD">Broad: related searches too</option>' +
          '<option value="PHRASE">Phrase: searches that include the meaning</option>' +
          '<option value="EXACT">Exact: same meaning only</option></select></label>' +
        '<div class="camp-paths"><span class="camp-paths-label">Display path</span>' +
          '<span class="camp-paths-row"><span class="dsubtle" data-ad-domain>yourstore.com</span>/' +
          '<input name="ad_path1" maxlength="15" placeholder="forecast" aria-label="Display path 1">/' +
          '<input name="ad_path2" maxlength="15" placeholder="planning" aria-label="Display path 2"></span>' +
          '<small>Optional words shown in the ad\'s web address.</small></div>' +
      '</div>' +
    '</div>' +
    '<div class="ads-fields camp-grid-ad">' +
      '<label>Headlines<textarea name="ad_headlines" rows="7" placeholder="Forecast better&#10;In Stock &amp; Ready To Ship&#10;Plan stock with AI"></textarea><small data-count="headlines"></small></label>' +
      '<label>Descriptions<textarea name="ad_descriptions" rows="4" placeholder="Plan stock with AI demand forecasts.&#10;Advertise only what you can deliver."></textarea><small data-count="descriptions"></small></label>' +
    '</div>' +
    '<div class="camp-ad-preview" aria-label="Ad preview"><span class="camp-ad-preview-tag">Preview</span>' +
      '<div class="camp-ad-sponsored">Sponsored</div><div class="camp-ad-url" data-ad-preview="url"></div>' +
      '<div class="camp-ad-head" data-ad-preview="head"></div><div class="camp-ad-desc" data-ad-preview="desc"></div></div>';
  document.getElementById('ads-add-scope').after(adBox);
  var adEl = function (n) { return planForm.elements['ad_' + n] || planForm.elements[n]; };
  function adLines(n) {
    var seen = {};
    return adEl(n).value.split('\n').map(function (v) { return v.trim(); })
      .filter(function (v) { if (!v || seen[v.toLowerCase()]) return false; seen[v.toLowerCase()] = 1; return true; });
  }
  function updateAdHelp() {
    Object.keys(AD_LIMITS).forEach(function (n) {
      var lim = AD_LIMITS[n], lines = adLines(n), out = adBox.querySelector('[data-count="' + n + '"]');
      var long = lines.filter(function (v) { return v.length > lim[2]; });
      var bad = long.length || (lines.length && (lines.length < lim[0] || lines.length > lim[1]));
      out.textContent = lines.length + ' of ' + lim[0] + '–' + lim[1] + ', one per line, up to ' + lim[2] + ' characters each' +
        (long.length ? ' · too long: "' + long[0] + '" (' + long[0].length + ')' : '');
      out.classList.toggle('camp-bad', Boolean(bad));
    });
    var host = '';
    try { host = new URL(adEl('final_url').value).hostname.replace(/^www\./, ''); } catch (e) { host = ''; }
    adBox.querySelector('[data-ad-domain]').textContent = host || 'yourstore.com';
    var heads = adLines('headlines'), descs = adLines('descriptions');
    var paths = [adEl('path1').value.trim(), adEl('path2').value.trim()].filter(Boolean);
    adBox.querySelector('[data-ad-preview="url"]').textContent = [host || 'yourstore.com'].concat(paths).join(' › ');
    adBox.querySelector('[data-ad-preview="head"]').textContent = heads.slice(0, 3).join(' | ') || 'Your headlines appear here';
    adBox.querySelector('[data-ad-preview="desc"]').textContent = descs.slice(0, 2).join(' ') || 'Your descriptions appear here.';
  }
  adBox.addEventListener('input', updateAdHelp);
  function showAdSection() { adBox.hidden = planForm.elements.platform.value !== 'google'; }
  planForm.elements.platform.addEventListener('change', showAdSection);
  function fillAd(ad, readOnly) {
    ad = ad || {};
    adEl('ad_group_name').value = ad.ad_group_name || '';
    adEl('final_url').value = ad.final_url || '';
    adEl('max_cpc').value = ad.max_cpc || '';
    adEl('match_type').value = ad.match_type || 'BROAD';
    adEl('path1').value = ad.path1 || '';
    adEl('path2').value = ad.path2 || '';
    adEl('keywords').value = (ad.keywords || []).join('\n');
    adEl('headlines').value = (ad.headlines || []).join('\n');
    adEl('descriptions').value = (ad.descriptions || []).join('\n');
    adBox.querySelectorAll('input, select, textarea').forEach(function (c) { c.disabled = Boolean(readOnly); });
    showAdSection();
    updateAdHelp();
  }
  // The org's most recently saved Google ad that has a landing page.
  var lastGoogleAd = null;
  function pickLastGoogleAd(plans) {
    var best = null, bestAt = '';
    plans.forEach(function (p) {
      var at = p.updated_at || p.created_at || '';
      if (p.platform === 'google' && p.ad && p.ad.final_url && (!best || at > bestAt)) { best = p.ad; bestAt = at; }
    });
    return best;
  }
  function readAd() {
    var ad = {
      ad_group_name: adEl('ad_group_name').value.trim(), final_url: adEl('final_url').value.trim(),
      match_type: adEl('match_type').value, keywords: adLines('keywords'),
      headlines: adLines('headlines'), descriptions: adLines('descriptions'),
      path1: adEl('path1').value.trim(), path2: adEl('path2').value.trim(),
    };
    if (adEl('max_cpc').value !== '') ad.max_cpc = Number(adEl('max_cpc').value);
    var empty = !ad.final_url && !ad.keywords.length && !ad.headlines.length && !ad.descriptions.length && ad.max_cpc == null;
    return empty ? null : ad;
  }

  function updateLaunchButtons() {
    var ready = plansMeta.can_edit && plansMeta.google_ads.ready;
    var google = planForm.elements.platform.value === 'google';
    commitLaunchBtn.hidden = !ready || !google || planForm.dataset.readonly === '1';
    // With a launch button there, plain Commit becomes the secondary action.
    commitPlanBtn.classList.toggle('camp-btn-quiet', !commitLaunchBtn.hidden);
    var lst = currentPlan ? launchState(currentPlan) : '';
    launchNowBtn.hidden = !(ready && currentPlan && currentPlan.status === 'committed' &&
      currentPlan.platform === 'google' && (lst === '' || lst === 'failed'));
    launchNowBtn.querySelector('span').textContent = lst === 'failed' ? 'Retry launch to Google' : 'Launch to Google';
    launchNowBtn.disabled = false;
  }
  planForm.elements.platform.addEventListener('change', updateLaunchButtons);
  launchNowBtn.onclick = function () {
    if (!currentPlan) return;
    launchPlan(currentPlan, launchNowBtn, plansMeta.google_ads.currency, function () { planForm.hidden = true; });
  };

  function addScope(line) {
    var row = document.getElementById('ads-scope-template').content.firstElementChild.cloneNode(true);
    var input = function (name) { return row.querySelector('[name="' + name + '"]'); };
    if (line) {
      input('sku').value = line.sku;
      input('postal_codes').value = line.postal_codes.join(', ');
    }
    input('line_start').value = line ? line.start_date : planForm.elements.start_date.value;
    input('line_end').value = line ? line.end_date : planForm.elements.end_date.value;
    input('share').value = line ? line.share : (scopeLines.childElementCount ? '' : '100');
    row.querySelector('button').addEventListener('click', function () {
      if (scopeLines.childElementCount > 1) row.remove();
    });
    scopeLines.append(row);
  }

  function openPlan(plan, viewOnly) {
    currentPlan = plan;
    planForm.reset();
    scopeLines.replaceChildren();
    planError.textContent = '';
    document.getElementById('ads-plan-title').textContent = plan ? plan.name : 'New campaign';
    var stateChip = document.getElementById('ads-plan-state');
    if (stateChip) {
      stateChip.hidden = !plan;
      if (plan) { stateChip.textContent = STATUS_TEXT[plan.status] || plan.status; stateChip.dataset.status = plan.status; }
    }
    var readOnly = viewOnly || (plan && plan.status !== 'draft');
    ['code', 'name', 'platform', 'objective', 'daily_budget_yen', 'start_date', 'end_date'].forEach(function (name) {
      if (plan) planForm.elements[name].value = plan[name];
      planForm.elements[name].disabled = Boolean(readOnly);
    });
    planForm.elements.code.readOnly = Boolean(plan);
    renderLaunchDetails(plan);
    fillAd(plan && plan.ad, readOnly);
    if (plan) plan.scope.forEach(addScope);
    else addScope(null);
    scopeLines.querySelectorAll('input, button').forEach(function (control) {
      control.disabled = Boolean(readOnly);
    });
    ['ads-add-scope', 'ads-save-plan', 'ads-commit-plan'].forEach(function (id) {
      document.getElementById(id).hidden = Boolean(readOnly);
    });
    planForm.dataset.readonly = readOnly ? '1' : '';
    updateLaunchButtons();
    planForm.hidden = false;
    updatePlanTotal();
    planForm.scrollIntoView({ block: 'start', behavior: 'smooth' });
    if (!readOnly) planForm.elements.name.focus({ preventScroll: true });
  }

  function updatePlanTotal() {
    var out = document.getElementById('ads-plan-total');
    if (!out) return;
    var el = planForm.elements, budget = Number(el.daily_budget_yen.value);
    var start = el.start_date.value, end = el.end_date.value;
    if (!budget || !start || !end || end < start) { out.textContent = ''; return; }
    var days = planDays({ start_date: start, end_date: end });
    out.textContent = days + (days === 1 ? ' day' : ' days') + ' × ' + yen(budget) + ' = ' + yen(budget * days) + ' total';
  }
  ['daily_budget_yen', 'start_date', 'end_date'].forEach(function (n) {
    planForm.elements[n].addEventListener('input', updatePlanTotal);
  });
  // Scope-line dates follow the campaign dates until someone sets them:
  // a line added before the campaign dates were filled in no longer sits
  // there empty, silently blocking Save.
  ['start_date', 'end_date'].forEach(function (n) {
    var lineField = n === 'start_date' ? 'line_start' : 'line_end';
    var el = planForm.elements[n], last = '';
    el.addEventListener('focus', function () { last = el.value; });
    el.addEventListener('change', function () {
      scopeLines.querySelectorAll('[name="' + lineField + '"]').forEach(function (input) {
        if (!input.disabled && (!input.value || input.value === last)) input.value = el.value;
      });
      last = el.value;
    });
  });

  // ---- Campaign list: readable dates, budget per day and in total, what
  // each plan targets, a status pill, and quiet row actions. ----
  var STATUS_TEXT = { draft: 'Draft', committed: 'Committed', withdrawn: 'Withdrawn' };
  var PLATFORM_ICON = {
    google: '<svg viewBox="0 0 24 24" width="14" height="14" fill="#4285F4" aria-hidden="true"><path d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z"/></svg>',
    meta: '<svg viewBox="0 0 24 24" width="14" height="14" fill="#0668E1" aria-hidden="true"><path d="M6.9 4C3.4 4 0 8.6 0 14.4 0 18 1.7 20 4.4 20c2.3 0 3.8-1.6 6.6-6.6l.2-.4.3.5c2.4 4 4 6.5 6.7 6.5 2.6 0 4.8-2.2 4.8-6.2C23 8.8 20.1 4 16.6 4c-1.8 0-3.3 1.3-4.8 3.4C10.3 5.3 8.8 4 6.9 4zm10 2.1c2.2 0 4.1 3.5 4.1 7.9 0 1.7-.6 2.9-1.8 2.9-1.4 0-2.3-1.3-5.6-6.9l-.3-.6c1.2-2.1 2.4-3.3 3.6-3.3zM7 6.6c1.4 0 2.5 1 3.6 2.9-1.6 2.4-3.9 6.8-5.5 6.8-.9 0-1.6-.6-1.6-2.3C3.5 10.3 5.3 6.6 7 6.6z"/></svg>'
  };
  function planDays(plan) {
    var a = new Date(plan.start_date + 'T00:00:00Z'), b = new Date(plan.end_date + 'T00:00:00Z');
    return Math.round((b - a) / 86400000) + 1;
  }
  function shortDate(iso, withYear) {
    var d = new Date(iso + 'T00:00:00Z');
    return isNaN(d) ? iso : d.toLocaleDateString(undefined, withYear
      ? { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }
      : { day: 'numeric', month: 'short', timeZone: 'UTC' });
  }
  function yen(n) { return window.apraRupees ? window.apraRupees(n) : '₹' + Number(n).toLocaleString('en-IN'); }
  function cell(row, cls) { var td = row.insertCell(); if (cls) td.className = cls; return td; }
  function two(td, main, sub) {
    var b = document.createElement('span'); b.className = 'camp-main'; b.textContent = main;
    td.append(b);
    if (sub) { var s2 = document.createElement('span'); s2.className = 'camp-sub'; s2.textContent = sub; td.append(s2); }
  }
  function pill(status) {
    var p = document.createElement('span');
    p.className = 'camp-pill'; p.dataset.status = status; p.textContent = STATUS_TEXT[status] || status;
    return p;
  }
  function renderSummary(plans) {
    var box = document.getElementById('ads-plan-summary');
    if (!box) return;
    box.replaceChildren();
    if (!plans.length) { box.hidden = true; return; }
    var live = plans.filter(function (p) { return p.status === 'committed'; });
    var drafts = plans.filter(function (p) { return p.status === 'draft'; }).length;
    var total = live.reduce(function (s, p) { return s + p.daily_budget_yen * planDays(p); }, 0);
    [['Committed', live.length, live.length === 1 ? 'plan in forecasting' : 'plans in forecasting'],
     ['Drafts', drafts, 'not used yet'],
     ['Committed spend', yen(total), 'over all committed dates']].forEach(function (s) {
      var d = document.createElement('div');
      var dt = document.createElement('dt'); dt.textContent = s[0];
      var dd = document.createElement('dd'); dd.textContent = s[1];
      var note = document.createElement('dd'); note.className = 'camp-note'; note.textContent = s[2];
      d.append(dt, dd, note); box.append(d);
    });
    box.hidden = false;
  }

  // ---- Google Ads launch (test accounts only, see the campaigns service).
  function launchState(plan) {
    var l = plan.launch || {};
    if (l.campaign_id) return 'launched';
    return l.status || '';
  }
  function launchLine(plan) {
    var l = plan.launch || {}, st = launchState(plan);
    if (!st) return null;
    var line = document.createElement('span');
    line.className = 'camp-launch';
    line.dataset.state = st;
    if (st === 'launched') {
      line.append(document.createTextNode('On Google Ads · ' + (l.status === 'PAUSED' ? 'Paused' : (l.status || '').toLowerCase())));
      if (l.url) {
        var a = document.createElement('a');
        a.href = l.url; a.target = '_blank'; a.rel = 'noopener';
        a.textContent = 'Open ↗';
        a.setAttribute('aria-label', 'Open campaign ' + l.campaign_id + ' in Google Ads');
        a.onclick = function (e) { e.stopPropagation(); };
        line.append(' ', a);
      } else {
        line.append(document.createTextNode(' · ID ' + l.campaign_id));
      }
    } else if (st === 'launching') {
      line.textContent = 'Launching on Google…';
    } else if (st === 'failed') {
      line.textContent = 'Launch failed';
      line.title = l.error || '';
    }
    return line;
  }
  function launchPlan(plan, btn, currency, after) {
    var cur = currency || 'the Google account\'s currency';
    if (!confirm('Create "' + plan.name + '" in your Google Ads TEST account?\n\n' +
      'It is created paused, in a test account: no ads run and nothing is charged. ' +
      'Daily budget ' + yen(plan.daily_budget_yen) + ' is sent to Google as ' + cur + '.')) return;
    btn.disabled = true;
    (btn.querySelector('span') || btn).textContent = 'Launching…';
    planStatus.textContent = '';
    var failure = '';
    postPlan({ action: 'launch', code: plan.code, version: plan.version })
      .catch(function (err) { failure = err.message; })
      .then(function () { if (after) after(); return loadCampaigns(); })
      .then(function () { if (failure) planStatus.textContent = failure; });
  }
  function renderLaunchDetails(plan) {
    var box = document.getElementById('ads-plan-launch');
    if (!box) {
      box = document.createElement('dl');
      box.id = 'ads-plan-launch';
      box.className = 'camp-launch-box';
      planForm.querySelector('.camp-form-head').after(box);
    }
    box.replaceChildren();
    var l = (plan && plan.launch) || {};
    function add(k, v) {
      if (v == null || v === '') return;
      var d = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k;
      if (v instanceof Node) dd.append(v); else dd.textContent = v;
      d.append(dt, dd); box.append(d);
    }
    if (l.campaign_id) {
      var link = null;
      if (l.url) { link = document.createElement('a'); link.href = l.url; link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open in Google Ads ↗'; }
      add('Google Ads', link || 'Campaign ' + l.campaign_id);
      add('Campaign ID', l.campaign_id);
      add('Account', l.customer_id ? l.customer_id.replace(/(\d{3})(\d{3})(\d{4})/, '$1-$2-$3') + ' (test)' : '');
      add('Status', l.status === 'PAUSED' ? 'Paused' : l.status);
      if (l.ad_group_id) add('Ad group', 'ID ' + l.ad_group_id + (l.keywords_added != null ? ' · ' + l.keywords_added + ' keywords · 1 responsive search ad' : ''));
      else add('Ad group', 'Not created by APRABot (launched before ad groups were supported)');
      add('Budget currency', l.currency);
      add('Postal codes targeted', (l.postal_targeted || []).join(', ') || 'None');
      if ((l.postal_missing || []).length) add('Not found on Google', l.postal_missing.join(', '));
      if (l.geo_error) add('Targeting note', l.geo_error);
      add('Launched', l.launched_at ? new Date(l.launched_at).toLocaleString() : '');
    } else if (l.status === 'failed') {
      add('Google Ads', 'Launch failed');
      add('Reason', l.error);
    }
    box.hidden = !box.children.length;
  }

  // Withdrawn plans stay on record but are hidden until asked for.
  var showWithdrawn = false;
  var withdrawnToggle = document.createElement('button');
  withdrawnToggle.type = 'button';
  withdrawnToggle.className = 'camp-btn camp-withdrawn-toggle';
  withdrawnToggle.hidden = true;
  document.getElementById('ads-plan-status').before(withdrawnToggle);
  function applyWithdrawnFilter() {
    var rows = document.querySelectorAll('#ads-plan-list tr[data-status="withdrawn"]');
    var visible = document.querySelectorAll('#ads-plan-list tr:not([data-status="withdrawn"])').length;
    rows.forEach(function (r) { r.hidden = !showWithdrawn; });
    withdrawnToggle.hidden = !rows.length;
    withdrawnToggle.textContent = (showWithdrawn ? 'Hide withdrawn' : 'Show withdrawn') + ' (' + rows.length + ')';
    withdrawnToggle.setAttribute('aria-expanded', String(showWithdrawn));
    if (rows.length && !visible && !showWithdrawn) planStatus.textContent = 'All campaign plans are withdrawn.';
    else if (planStatus.textContent === 'All campaign plans are withdrawn.') planStatus.textContent = '';
  }
  withdrawnToggle.onclick = function () { showWithdrawn = !showWithdrawn; applyWithdrawnFilter(); };

  function loadCampaigns() {
    var list = document.getElementById('ads-plan-list');
    planStatus.textContent = 'Loading campaigns…';
    return apiFetch(PLANS_API).then(function (res) {
      if (!res.ok) throw new Error(res.body.error || 'Could not load campaign plans.');
      if (!Array.isArray(res.body.plans)) throw new Error('Campaign planning is unavailable.');
      document.getElementById('ads-new-plan').disabled = !res.body.can_edit;
      plansMeta = { can_edit: Boolean(res.body.can_edit), google_ads: res.body.google_ads || {} };
      lastGoogleAd = pickLastGoogleAd(res.body.plans);
      if (!planForm.hidden) updateLaunchButtons();
      list.replaceChildren();
      var plans = res.body.plans.slice().sort(function (a, b) {
        var order = { draft: 0, committed: 1, withdrawn: 2 };
        return (order[a.status] - order[b.status]) || a.start_date.localeCompare(b.start_date);
      });
      renderSummary(plans);
      list.closest('.camp-list').classList.toggle('is-empty', !plans.length);
      planStatus.textContent = plans.length ? '' : 'No campaign plans yet. Create one to plan ad spend by SKU and postal code.';
      plans.forEach(function (plan) {
        var row = list.insertRow();
        row.className = 'camp-row';
        row.dataset.status = plan.status;
        var editable = res.body.can_edit && plan.status === 'draft';
        var open = function () { openPlan(plan, !res.body.can_edit); };
        two(cell(row), plan.name, plan.code);
        var pf = cell(row);
        pf.innerHTML = '<span class="camp-platform">' + (PLATFORM_ICON[plan.platform] || '') +
          escHtml(plan.platform === 'meta' ? 'Meta' : 'Google') + '</span>';
        if (plan.objective) { var ob = document.createElement('span'); ob.className = 'camp-sub'; ob.textContent = plan.objective; pf.append(ob); }
        var days = planDays(plan);
        two(cell(row), shortDate(plan.start_date) + ' – ' + shortDate(plan.end_date, true), days + (days === 1 ? ' day' : ' days'));
        two(cell(row, 'num'), yen(plan.daily_budget_yen) + ' / day', yen(plan.daily_budget_yen * days) + ' total');
        var skus = Array.from(new Set((plan.scope || []).map(function (l) { return l.sku; })));
        var pins = Array.from(new Set([].concat.apply([], (plan.scope || []).map(function (l) { return l.postal_codes || []; }))));
        two(cell(row), skus.slice(0, 2).join(', ') + (skus.length > 2 ? ' +' + (skus.length - 2) : ''),
          pins.length + (pins.length === 1 ? ' postal code' : ' postal codes'));
        var stCell = cell(row);
        stCell.append(pill(plan.status));
        var ll = launchLine(plan);
        if (ll) stCell.append(ll);
        var actions = cell(row, 'camp-acts');
        var view = document.createElement('button');
        view.type = 'button';
        view.className = 'camp-btn';
        view.textContent = editable ? 'Edit' : 'View';
        view.setAttribute('aria-label', view.textContent + ' ' + plan.name);
        view.onclick = function (e) { e.stopPropagation(); open(); };
        actions.append(view);
        var lst = launchState(plan);
        var gads = res.body.google_ads || {};
        if (res.body.can_edit && gads.ready && plan.status === 'committed' && plan.platform === 'google' &&
            (lst === '' || lst === 'failed')) {
          var go = document.createElement('button');
          go.type = 'button';
          go.className = 'camp-btn camp-btn-go';
          go.innerHTML = GOOGLE_G + '<span></span>';
          go.querySelector('span').textContent = lst === 'failed' ? 'Retry launch' : 'Launch to Google';
          go.title = 'Creates it paused in your Google Ads test account. No ads run and nothing is charged.';
          go.setAttribute('aria-label', 'Launch ' + plan.name + ' on Google Ads test account');
          go.onclick = function (e) { e.stopPropagation(); launchPlan(plan, go, gads.currency); };
          actions.append(go);
        }
        if (res.body.can_edit && plan.status === 'committed' && lst !== 'launched') {
          var withdraw = document.createElement('button');
          withdraw.type = 'button';
          withdraw.className = 'camp-btn camp-btn-danger';
          withdraw.textContent = 'Withdraw';
          withdraw.setAttribute('aria-label', 'Withdraw ' + plan.name);
          withdraw.onclick = function (e) {
            e.stopPropagation();
            if (!confirm('Withdraw this plan from future forecast runs? Its history will remain.')) return;
            withdraw.disabled = true;
            postPlan({ action: 'withdraw', code: plan.code, version: plan.version })
              .then(function () { planForm.hidden = true; return loadCampaigns(); })
              .catch(function (err) { planStatus.textContent = err.message; })
              .finally(function () { withdraw.disabled = false; });
          };
          actions.append(withdraw);
        }
        row.addEventListener('click', open);
      });
      applyWithdrawnFilter();
    }).catch(function (err) { planStatus.textContent = err.message; });
  }

  function postPlan(payload) {
    return apiFetch(PLANS_API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }).then(function (res) {
      if (!res.ok) throw new Error(res.body.error || 'Could not save the campaign plan.');
      return res.body;
    });
  }

  planForm.addEventListener('submit', function (event) {
    event.preventDefault();
    var action = event.submitter ? event.submitter.value : 'save';
    var launching = action === 'commit_launch';
    if (launching) action = 'commit';
    var stockWarning = 'Available stock and expected uplift could not be verified. Commit this plan to forecasting anyway?';
    if (launching) {
      var cur = plansMeta.google_ads.currency || 'the Google account\'s currency';
      if (!confirm('Commit "' + (planForm.elements.name.value || 'this plan') + '" and create it in your Google Ads TEST account?\n\n' +
        'Available stock and expected uplift could not be verified; the plan will still feed forecasts.\n' +
        'On Google it is created paused, with its ad group, keywords and ad, in a test account: no ads run and nothing is charged. ' +
        'Daily budget ' + yen(Number(planForm.elements.daily_budget_yen.value)) + ' is sent to Google as ' + cur + '.')) return;
    } else if (action === 'commit' && !confirm(stockWarning)) return;
    var values = Object.fromEntries(new FormData(planForm));
    var scope = Array.from(scopeLines.children, function (line) {
      var get = function (name) { return line.querySelector('[name="' + name + '"]').value; };
      return {
        sku: get('sku').trim().toUpperCase(),
        postal_codes: get('postal_codes').split(',').map(function (postal) { return postal.trim().toUpperCase(); }).filter(Boolean),
        start_date: get('line_start'), end_date: get('line_end'), share: Number(get('share')),
      };
    });
    var payload = {
      action: action, code: values.code.trim().toUpperCase(),
      name: values.name, platform: values.platform, objective: values.objective,
      daily_budget_yen: Number(values.daily_budget_yen), start_date: values.start_date,
      end_date: values.end_date, scope: scope, stock_unavailable_ack: action === 'commit',
    };
    if (values.platform === 'google') payload.ad = readAd();
    if (currentPlan) payload.version = currentPlan.version;
    var buttons = planForm.querySelectorAll('button');
    buttons.forEach(function (button) { button.disabled = true; });
    planError.textContent = 'Saving…';
    postPlan(payload).then(function (saved) {
      if (!launching) return '';
      planError.textContent = 'Committed. Launching on Google…';
      return postPlan({ action: 'launch', code: saved.code, version: saved.version }).then(function () { return ''; },
        function (err) { return 'Committed, but the Google launch failed: ' + err.message + ' Use Retry launch to try again.'; });
    }).then(function (note) {
      planError.textContent = '';
      planForm.hidden = true;
      return loadCampaigns().then(function () { if (note) planStatus.textContent = note; });
    }).catch(function (err) {
      planError.textContent = err.message;
    }).finally(function () {
      buttons.forEach(function (button) { button.disabled = false; });
    });
  });

  document.getElementById('ads-new-plan').onclick = function () { openPlan(null); };
  document.getElementById('ads-add-scope').onclick = function () {
    if (scopeLines.childElementCount < 20) addScope(null);
  };
  document.getElementById('ads-close-plan').onclick = function () { planForm.hidden = true; };
  window.loadAdsCampaigns = loadCampaigns;

  // Opens a new campaign form filled in from elsewhere in the app (Demand
  // boost on AI Insights and Forecasts). Nothing is saved: the person adds
  // what's missing (budget, ad) and saves or commits it themselves.
  window.openCampaignDraft = function (d) {
    goToCampaigns();
    openPlan(null);
    var el = planForm.elements;
    ['name', 'code', 'objective', 'start_date', 'end_date'].forEach(function (n) { if (d[n]) el[n].value = d[n]; });
    if (d.platform) { el.platform.value = d.platform; el.platform.dispatchEvent(new Event('change')); }
    scopeLines.replaceChildren();
    (d.scope && d.scope.length ? d.scope : [null]).forEach(addScope);
    updatePlanTotal();
    if (d.ad) {
      fillAd(d.ad, false);
      // Landing page and bid aren't known for a SKU: start from the org's
      // last Google ad. Only blank fields are filled, so typing wins.
      var fromLast = function () {
        if (!lastGoogleAd || currentPlan || planForm.hidden) return;
        if (!adEl('final_url').value && lastGoogleAd.final_url) adEl('final_url').value = lastGoogleAd.final_url;
        if (!adEl('max_cpc').value && lastGoogleAd.max_cpc) adEl('max_cpc').value = lastGoogleAd.max_cpc;
        updateAdHelp();
      };
      if (lastGoogleAd) fromLast();
      else apiFetch(PLANS_API).then(function (res) {
        if (res.ok && Array.isArray(res.body.plans)) { lastGoogleAd = pickLastGoogleAd(res.body.plans); fromLast(); }
      }).catch(function () {});
    }
    planError.textContent = d.note || '';
    el.daily_budget_yen.focus({ preventScroll: true });
  };

  // ---- Performance: launched campaigns with Google's live status and
  // results (read-only). Test accounts never serve ads, so their results
  // are real zeros; the page says so instead of looking broken.
  var PERF_API = CAMPAIGNS_API + '?view=performance';
  function googleStatus(g) {
    if (!g) return 'Unknown';
    if (g.status === 'REMOVED') return 'Removed';
    if (g.status === 'PAUSED') return 'Paused';
    return ({ SERVING: 'Running', PENDING: 'Scheduled', ENDED: 'Ended', SUSPENDED: 'Suspended', NONE: 'Not serving' })[g.serving_status] || 'Enabled';
  }
  function perfNum(n) { return n == null ? '—' : Number(n).toLocaleString('en-IN'); }
  // Loading: a skeleton the first time (nothing on screen yet), otherwise
  // the current results stay put and only the Refresh button spins.
  var perfLoaded = false, perfSlowTimer = null;
  function setPerfLoading(on) {
    var box = document.getElementById('perf-loading'), slow = document.getElementById('perf-loading-slow');
    var btn = document.getElementById('perf-refresh');
    clearTimeout(perfSlowTimer);
    if (slow) slow.hidden = true;
    if (btn) {
      btn.disabled = on;
      btn.innerHTML = on && perfLoaded ? '<span class="amp-spinner"></span>Refreshing…' : 'Refresh';
      btn.setAttribute('aria-busy', on ? 'true' : 'false');
    }
    if (!box) return;
    var skeleton = on && !perfLoaded;
    box.hidden = !skeleton;
    box.setAttribute('aria-busy', skeleton ? 'true' : 'false');
    ['perf-note', 'perf-summary', 'perf-table', 'perf-checked'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el && skeleton) el.hidden = true;
    });
    if (skeleton) perfSlowTimer = setTimeout(function () { if (slow) slow.hidden = false; }, 8000);
  }
  function perfDaysUntil(iso) {
    var d = new Date(iso + 'T00:00:00'), now = new Date(); now.setHours(0, 0, 0, 0);
    return Math.round((d - now) / 86400000);
  }
  function goToCampaigns() {
    var li = Array.prototype.find.call(document.querySelectorAll('.dnav li'), function (l) { return l.textContent.trim() === 'Campaigns'; });
    if (li) li.click();
  }
  function perfStat(label, value, note, tone) {
    var dv = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd'), n = document.createElement('dd');
    dt.textContent = label; dd.textContent = value; n.className = 'camp-note'; n.textContent = note;
    if (tone) dv.dataset.tone = tone;
    dv.append(dt, dd, n); return dv;
  }
  function loadPerformance() {
    var rows = document.getElementById('perf-rows'), table = document.getElementById('perf-table');
    var status = document.getElementById('perf-status'), note = document.getElementById('perf-note');
    var sum = document.getElementById('perf-summary'), checked = document.getElementById('perf-checked');
    if (!rows) return Promise.resolve();
    status.textContent = '';
    setPerfLoading(true);
    return apiFetch(PERF_API).then(function (res) {
      if (!res.ok || !Array.isArray(res.body.campaigns)) throw new Error((res.body && res.body.error) || 'Could not load performance.');
      var d = res.body, list = d.campaigns;
      rows.replaceChildren();
      table.hidden = !list.length;
      var tot = { impressions: 0, clicks: 0, cost: 0, conversions: 0, daily: 0, planned: 0 }, known = 0, running = 0, paused = 0;
      list.forEach(function (c) {
        var g = c.google, row = rows.insertRow(), days = planDays(c);
        var daily = g ? g.daily_budget : c.plan_daily_budget, planned = daily * days;
        row.className = 'camp-row perf-row';
        // Campaign, with the platform's mark
        var nc = cell(row), nm = document.createElement('div'); nm.className = 'perf-name';
        nm.innerHTML = PLATFORM_ICON[c.platform || 'google'] || '';
        var nt = document.createElement('div'); two(nt, c.name, c.code); nm.append(nt); nc.append(nm);
        // Status, in plain words
        var label = googleStatus(g), st = cell(row), p = document.createElement('span');
        p.className = 'camp-pill perf-state'; p.dataset.state = label.toLowerCase().replace(/\s+/g, '-'); p.textContent = label; st.append(p);
        if (g && g.status === 'ENABLED' && g.serving_status === 'SERVING') running++; else if (g && g.status === 'PAUSED') paused++;
        var until = perfDaysUntil(c.start_date), left = perfDaysUntil(c.end_date);
        var when = until > 0 ? 'Starts in ' + until + (until === 1 ? ' day' : ' days') : left < 0 ? 'Ended' : until === 0 ? 'Starts today' : 'Day ' + (1 - until) + ' of ' + days;
        var ws = document.createElement('span'); ws.className = 'camp-sub'; ws.textContent = when; st.append(ws);
        // Schedule with progress through the campaign's days
        var sc = cell(row); two(sc, shortDate(c.start_date) + ' – ' + shortDate(c.end_date, true), days + (days === 1 ? ' day' : ' days'));
        var done = until > 0 ? 0 : left < 0 ? days : Math.min(days, 1 - until);
        var bar = document.createElement('span'); bar.className = 'perf-bar'; bar.setAttribute('aria-hidden', 'true');
        var fill = document.createElement('i'); fill.style.width = (100 * done / days) + '%'; bar.append(fill); sc.append(bar);
        two(cell(row, 'num'), yen(daily) + ' / day', yen(planned) + ' planned');
        tot.daily += daily; tot.planned += planned;
        // Results: zeros are dimmed so real numbers stand out once they come
        function res(v, text) { var td = cell(row, 'num perf-res'); td.textContent = text; if (!v) td.classList.add('is-zero'); return td; }
        if (g) {
          known++;
          ['impressions', 'clicks', 'cost', 'conversions'].forEach(function (k) { tot[k] += Number(g[k]) || 0; });
          res(g.impressions, perfNum(g.impressions));
          res(g.clicks, perfNum(g.clicks));
          res(g.impressions, g.impressions ? (100 * g.clicks / g.impressions).toFixed(2) + '%' : '—');
          var spent = res(g.cost, yen(g.cost)), of = document.createElement('span'); of.className = 'camp-sub'; of.textContent = 'of ' + yen(planned); spent.append(of);
          res(g.conversions, perfNum(Math.round(g.conversions * 10) / 10));
        } else {
          for (var i = 0; i < 5; i++) res(0, '—');
        }
        var lk = cell(row, 'camp-acts');
        if (c.url) {
          var a = document.createElement('a'); a.href = c.url; a.target = '_blank'; a.rel = 'noopener';
          a.className = 'camp-btn perf-open'; a.textContent = 'Google Ads ↗';
          a.setAttribute('aria-label', 'Open ' + c.name + ' in Google Ads'); lk.append(a);
        }
      });
      sum.replaceChildren();
      if (list.length) {
        sum.append(
          perfStat('Campaigns', list.length, running + ' running · ' + paused + ' paused'),
          perfStat('Daily budget', yen(tot.daily), 'across all campaigns'),
          perfStat('Impressions', known ? perfNum(tot.impressions) : '—', tot.clicks ? perfNum(tot.clicks) + ' clicks' : 'no clicks yet'),
          perfStat('Spent', known ? yen(tot.cost) : '—', 'of ' + yen(tot.planned) + ' planned'));
      }
      sum.hidden = !list.length;
      // One banner: Google error first, then the test-account note, then a to-do
      note.replaceChildren();
      var parts = 0;
      function line(cls, tag, text, action) {
        var p2 = document.createElement('p'); p2.className = 'perf-line ' + cls;
        if (tag) { var t = document.createElement('span'); t.className = 'perf-tag'; t.textContent = tag; p2.append(t); }
        p2.append(document.createTextNode(text));
        if (action) { var b = document.createElement('button'); b.type = 'button'; b.className = 'perf-link'; b.textContent = action[0]; b.onclick = action[1]; p2.append(b); }
        note.append(p2); parts++;
      }
      if (d.error) line('is-error', 'Google Ads', 'Couldn’t get live results: ' + String(d.error).replace(/^Google Ads:\s*/, ''));
      if (list.length && d.test_account) line('', 'Test account', 'Google never shows ads from test accounts, so results stay at 0. Real numbers appear once campaigns run in a live, billed account.');
      if (d.committed_not_launched) line('is-todo', null, d.committed_not_launched + (d.committed_not_launched === 1 ? ' committed Google plan isn’t' : ' committed Google plans aren’t') + ' launched yet. ', ['Go to Campaigns →', goToCampaigns]);
      note.hidden = !parts;
      status.replaceChildren();
      if (!list.length) {
        status.className = 'perf-empty';
        var h = document.createElement('strong'); h.textContent = 'No campaigns on Google Ads yet';
        var tx = document.createElement('span'); tx.textContent = 'Launch a committed Google plan from Campaigns and its live results show up here.';
        var go = document.createElement('button'); go.type = 'button'; go.className = 'camp-btn'; go.textContent = 'Go to Campaigns'; go.onclick = goToCampaigns;
        status.append(h, tx, go);
      } else status.className = 'dsubtle';
      checked.textContent = list.length ? 'Checked ' + new Date(d.checked_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
      checked.title = list.length ? new Date(d.checked_at).toLocaleString() : '';
      checked.hidden = !list.length;
      perfLoaded = true;
    }).catch(function (err) {
      status.className = 'dsubtle';
      status.textContent = err.message + (perfLoaded ? ' Showing the last results.' : '');
    }).finally(function () { setPerfLoading(false); });
  }
  window.loadAdsPerformance = loadPerformance;
  var perfBtn = document.getElementById('perf-refresh');
  if (perfBtn) perfBtn.onclick = function () { loadPerformance(); };

  window.loadAdsProducts = loadProducts;
  window.loadAdsIntegrations = loadConnectAccounts;
  document.addEventListener('DOMContentLoaded', function () {
    var refreshBtn = document.getElementById('amp-shopify-refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', refreshShopifyCatalog);
    var addBtn = document.getElementById('amp-manual-add-btn');
    if (addBtn) addBtn.addEventListener('click', addManualCatalogItem);
    var searchBox = document.getElementById('amp-shopify-search');
    if (searchBox) searchBox.addEventListener('input', function () {
      shopifyCatalogState.search = searchBox.value;
      renderShopifyCatalog();
    });
    document.querySelectorAll('#amp-shopify-catalog-table .amp-sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var key = th.dataset.sortKey;
        if (shopifyCatalogState.sortKey === key) shopifyCatalogState.sortDir *= -1;
        else { shopifyCatalogState.sortKey = key; shopifyCatalogState.sortDir = 1; }
        renderShopifyCatalog();
      });
    });
  });
})();
