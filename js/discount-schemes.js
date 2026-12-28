(function () {
  'use strict';
  const api = 'https://ktksptlz75.execute-api.us-east-1.amazonaws.com/scenarios?view=schemes';
  const get = id => document.getElementById(id);
  const form = get('scheme-form');
  const scopes = get('scheme-scope');
  const registry = get('scheme-registry');
  const status = get('scheme-status');
  let schemes = [], canEdit = false, editing = null, displayOnly = false, opener = null;

  async function request(payload) {
    const response = await APRA_SESSION.fetch(api, {
      method: payload ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load discount schemes.');
    return data;
  }

  async function load() {
    status.textContent = 'Loading schemes…';
    try {
      const data = await request();
      if (!Array.isArray(data.schemes)) throw new Error('The discount schemes service is unavailable.');
      schemes = data.schemes;
      canEdit = data.can_edit;
      get('scheme-new').disabled = !canEdit;
      get('scheme-upload').disabled = !canEdit;
      render();
    } catch (error) {
      status.textContent = error.message;
    }
  }

  function button(label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'dbtn';
    button.textContent = label;
    button.onclick = action;
    return button;
  }

  function render() {
    const search = get('scheme-search').value.trim().toLowerCase();
    const filter = get('scheme-filter').value;
    const source = get('scheme-source').value;
    const visible = schemes.filter(scheme =>
      (!filter || scheme.status === filter) &&
      (!source || (source === 'detected' ? scheme.detected : scheme.version)) &&
      (scheme.code + ' ' + (scheme.name || '')).toLowerCase().includes(search));
    const list = get('scheme-list');
    list.replaceChildren();
    status.textContent = visible.length ? '' : 'No matching discount schemes.';
    visible.forEach(scheme => {
      const line = list.insertRow();
      const starts = (scheme.scope || []).map(item => item.start_date).sort();
      const ends = (scheme.scope || []).map(item => item.end_date).sort();
      const dates = starts.length ? starts[0] + ' to ' + ends.at(-1)
        : scheme.first_seen ? scheme.first_seen + ' to ' + scheme.last_seen : '—';
      const today = new Date().toISOString().slice(0, 10);
      const stage = scheme.status === 'committed' && starts.length
        ? 'Committed · ' + (today < starts[0] ? 'Planned' : today > ends.at(-1) ? 'Past' : 'Active')
        : scheme.status === 'draft' ? 'Saved' : scheme.status === 'withdrawn' ? 'Withdrawn' : 'Needs details';
      [scheme.code, scheme.name || '—', offer(scheme) || scheme.mechanic || '—', dates,
        scheme.detected ? (scheme.version ? 'Created and detected' : 'Detected from sales') : 'Created',
        stage, scheme.observed_units?.toLocaleString() ?? '—', '—']
        .forEach(value => { line.insertCell().textContent = value; });
      const actions = line.insertCell();
      const editable = canEdit && scheme.status !== 'committed';
      actions.append(button(editable ? 'Edit' : 'View', () => open(scheme, !editable)));
      if (scheme.status === 'draft' && typeof window.useSchemeInScenario === 'function') {
        actions.append(button('Use in Scenarios', () => window.useSchemeInScenario(scheme.code)));
      }
      if (canEdit && scheme.status === 'committed') actions.append(button('Withdraw', async event => {
        if (!confirm('Withdraw this scheme from future runs?')) return;
        event.target.disabled = true;
        try {
          await request({code: scheme.code, version: scheme.version, action: 'withdraw'});
          form.hidden = true;
          await load();
        } catch (error) {
          status.textContent = error.message;
          event.target.disabled = false;
        }
      }));
    });
  }

  // "Buy 2 get 1" when every line has the same X and Y.
  function offer(scheme) {
    const lines = scheme.scope || [];
    const same = lines.length && lines.every(line => line.buy_quantity && line.free_quantity &&
      line.buy_quantity === lines[0].buy_quantity && line.free_quantity === lines[0].free_quantity);
    return scheme.mechanic === 'Buy X get Y' && same ? 'Buy ' + lines[0].buy_quantity + ' get ' + lines[0].free_quantity : '';
  }

  // Buy X get Y as the percentage off each unit that the forecast uses.
  function bundleDiscount(buy, free) {
    return 100 * Number(free) / (Number(buy) + Number(free));
  }

  function refreshBundlePreview(row) {
    const buy = row.querySelector('input[name="buy_quantity"]');
    const free = row.querySelector('input[name="free_quantity"]');
    const output = row.querySelector('[data-scheme-effective]');
    free.setCustomValidity('');
    if (!free.disabled && buy.value && free.value && bundleDiscount(buy.value, free.value) > 99) {
      free.setCustomValidity('That gives away more than 99%. Enter fewer free units or more units to buy.');
    }
    const complete = buy.value && free.value && buy.validity.valid && free.validity.valid;
    if (complete) {
      const total = Number(buy.value) + Number(free.value);
      output.textContent = 'Customer pays for ' + Number(buy.value).toLocaleString() + ' of every ' + total.toLocaleString() +
        ' units: ' + bundleDiscount(buy.value, free.value).toLocaleString(undefined, {maximumFractionDigits: 2}) + '% off each.';
    } else if (free.validity.customError) {
      output.textContent = free.validationMessage;
    } else {
      output.textContent = row.dataset.savedDiscount
        ? 'Saved as ' + row.dataset.savedDiscount + '% off. Enter X and Y to replace it.'
        : 'Enter whole numbers, for example buy 2, get 1 free.';
    }
  }

  function refreshScopeControls() {
    const rows = Array.from(scopes.children);
    const count = rows.length;
    get('scheme-scope-count').textContent = count ? count + (count === 1 ? ' line' : ' lines') : '';
    const mechanic = form.elements.mechanic.value;
    const flat = mechanic === 'Flat amount off';
    const bundle = mechanic === 'Buy X get Y';
    get('scheme-discount-help').textContent = bundle
      ? 'Enter how many units the customer buys (X) and how many more they get free (Y), for each scope line.'
      : flat ? 'Enter a discount amount in the selling price currency.'
        : 'Enter the effective discount percentage for each scope line.';
    rows.forEach((row, index) => {
      row.querySelector('legend').textContent = 'Scope line ' + (index + 1);
      const showBundle = bundle && (!displayOnly || row.dataset.hasBundle === 'true');
      const amount = row.querySelector('input[name="discount"]');
      row.querySelector('.scheme-scope-fields').classList.toggle('has-bundle', showBundle);
      row.querySelector('[data-scheme-bundle]').hidden = !showBundle;
      row.querySelector('[data-scheme-amount]').hidden = showBundle;
      row.querySelector('.scheme-discount-unit').hidden = flat;
      amount.disabled = showBundle || displayOnly;
      amount.required = !amount.disabled;
      amount.max = flat ? '1000000' : '99';
      row.querySelectorAll('[data-scheme-bundle] input').forEach(input => {
        input.disabled = !showBundle || displayOnly;
        input.required = !input.disabled;
      });
      refreshBundlePreview(row);
      const remove = row.querySelector('button');
      remove.hidden = displayOnly;
      remove.disabled = count < 2;
      remove.setAttribute('aria-label', 'Remove scope line ' + (index + 1));
    });
    get('scheme-add').disabled = count >= 30;
  }

  // All SKUs, or one from the approved forecast. A saved SKU that forecast no
  // longer has stays selectable so editing can't silently change it.
  function fillSkus(row) {
    const select = row.querySelector('[data-scheme-sku]');
    const value = row.querySelector('input[name="sku"]');
    const skus = window.DATA?.id ? Object.keys(window.DATA.skus || {}).sort() : [];
    if (value.value && value.value !== 'ALL' && !skus.includes(value.value)) skus.push(value.value);
    select.replaceChildren(new Option('Choose SKU', ''), new Option('All SKUs' + (window.DATA?.id ? ' (' + Object.keys(window.DATA.skus || {}).length + ')' : ''), 'ALL'),
      ...skus.map(sku => new Option(sku, sku)));
    select.value = value.value;
    select.addEventListener('change', () => { value.value = select.value; fillZips(row, true); });
  }

  // All postal codes, or one the chosen SKU sells in (any, for All SKUs).
  // After a SKU change a code that SKU doesn't sell in is cleared, since it
  // would have no effect; a saved scheme's own code is otherwise preserved.
  function fillZips(row, skuChanged) {
    const select = row.querySelector('[data-scheme-zip]');
    const value = row.querySelector('input[name="postal_code"]');
    const sku = row.querySelector('input[name="sku"]').value;
    const skus = window.DATA?.id ? window.DATA.skus || {} : {};
    const items = skus[sku] ? [skus[sku]] : Object.values(skus);
    const zips = [...new Set(items.flatMap(item => Object.keys(item.byZip || {})))].sort();
    if (value.value && value.value !== 'ALL' && !zips.includes(value.value)) {
      if (skuChanged && zips.length) value.value = '';
      else zips.push(value.value);
    }
    select.replaceChildren(new Option('Choose postal code', ''), new Option('All postal codes' + (window.DATA?.id ? ' (' + zips.length + ')' : ''), 'ALL'),
      ...zips.map(zip => new Option(zip, zip)));
    select.value = value.value;
    select.onchange = () => { value.value = select.value; };
  }

  function addLine(values = {}) {
    const row = get('scheme-line').content.firstElementChild.cloneNode(true);
    row.querySelectorAll('input').forEach(input => { input.value = values[input.name] ?? ''; });
    fillSkus(row);
    fillZips(row, false);
    row.dataset.hasBundle = String(values.buy_quantity != null && values.free_quantity != null);
    const amount = row.querySelector('input[name="discount"]');
    if (row.dataset.hasBundle === 'true') amount.value = ''; // worked out from X and Y
    else if (editing?.mechanic === 'Buy X get Y' && amount.value) row.dataset.savedDiscount = amount.value;
    row.querySelector('[data-scheme-bundle]').addEventListener('input', () => refreshBundlePreview(row));
    const start = row.querySelector('input[name="start_date"]');
    const end = row.querySelector('input[name="end_date"]');
    const syncDates = () => { end.min = start.value; };
    start.addEventListener('change', syncDates);
    syncDates();
    row.querySelector('button').onclick = () => {
      const neighbor = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      refreshScopeControls();
      neighbor?.querySelector('select, input:not([type="hidden"])').focus();
    };
    scopes.append(row);
    return row;
  }

  function open(scheme, readOnly = false) {
    editing = scheme;
    displayOnly = readOnly;
    opener = document.activeElement;
    form.reset();
    scopes.replaceChildren();
    get('scheme-error').textContent = '';
    get('scheme-title').textContent = scheme ? (readOnly ? scheme.code : 'Edit scheme') : 'Create scheme';
    ['code', 'name', 'mechanic'].forEach(name => {
      if (scheme?.[name]) form.elements[name].value = scheme[name];
    });
    form.elements.code.readOnly = Boolean(scheme);
    if (scheme?.scope?.length) scheme.scope.forEach(addLine);
    else if (!readOnly) addLine({ start_date: scheme?.first_seen, end_date: scheme?.last_seen });
    form.querySelectorAll('input, select').forEach(control => { control.disabled = readOnly; });
    ['scheme-add', 'scheme-draft', 'scheme-commit', 'scheme-save-help'].forEach(id => { get(id).hidden = readOnly; });
    refreshScopeControls();
    registry.hidden = true;
    form.hidden = false;
    form.scrollIntoView({block:'start'});
    get('scheme-title').focus({preventScroll:true});
  }

  function close() {
    form.hidden = true;
    registry.hidden = false;
    if (opener?.isConnected && !opener.disabled && opener !== document.body) opener.focus();
    else get('scheme-new').focus();
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const action = event.submitter?.value || 'draft';
    const fields = form.elements;
    const mechanic = fields.mechanic.value;
    const scope = Array.from(scopes.children, row => {
      const entries = Object.fromEntries(Array.from(row.querySelectorAll('input:not(:disabled)'), input => [input.name, input.value.trim()]));
      entries.sku = entries.sku.toUpperCase();
      if (mechanic === 'Buy X get Y') {
        entries.buy_quantity = Number(entries.buy_quantity);
        entries.free_quantity = Number(entries.free_quantity);
        entries.discount = bundleDiscount(entries.buy_quantity, entries.free_quantity);
      } else entries.discount = Number(entries.discount);
      return entries;
    });
    if (action === 'commit' && !confirm('Commit this scheme and start a new forecast run?')) return;
    const controls = Array.from(form.querySelectorAll('button'));
    controls.forEach(button => { button.disabled = true; });
    form.setAttribute('aria-busy', 'true');
    const message = get('scheme-error');
    message.textContent = 'Saving…';
    try {
      const result = await request({action, code: fields.code.value, name: fields.name.value,
        mechanic, scope, version: editing?.version || 0});
      await load();
      close();
      if (action === 'draft') status.textContent = 'Saved. Use it in Scenarios with the button on its row.';
      if (result.warning) status.textContent = result.warning;
      if (result.scenario_id) status.textContent = 'Scheme committed. A forecast run has started in Scenarios.';
    } catch (error) {
      message.textContent = error.message;
    } finally {
      controls.forEach(button => { button.disabled = false; });
      refreshScopeControls();
      form.removeAttribute('aria-busy');
    }
  });

  // ---- Excel upload: Discount % only --------------------------------------
  const TEMPLATE_COLUMNS = ['scheme_id', 'scheme_name', 'sku', 'postal_code', 'start_date', 'end_date', 'discount_pct'];
  const MAX_LINES = 30;

  function isoDay(date) {
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
  }

  function downloadTemplate() {
    if (typeof XLSX === 'undefined') { status.textContent = 'The spreadsheet library did not load. Reload the page and try again.'; return; }
    const skus = window.DATA?.id ? Object.keys(window.DATA.skus || {}) : [];
    const start = new Date(); start.setDate(start.getDate() + 7);
    const end = new Date(start); end.setDate(end.getDate() + 13);
    const rows = [TEMPLATE_COLUMNS,
      ['FESTIVE10', 'Festive sale 10% off', skus[0] || 'ALL', 'ALL', isoDay(start), isoDay(end), 10]];
    const sheet = XLSX.utils.aoa_to_sheet(rows);
    sheet['!cols'] = [14, 26, 16, 14, 13, 13, 13].map(wch => ({ wch }));
    const help = XLSX.utils.aoa_to_sheet([
      ['Column', 'What to enter'],
      ['scheme_id', 'Short ID for the scheme, e.g. FESTIVE10. Rows with the same ID form one scheme (up to 30 rows).'],
      ['scheme_name', 'Name shown in Discount Schemes. Use the same name on every row of a scheme.'],
      ['sku', 'A SKU from your approved forecast, or ALL for every SKU.'],
      ['postal_code', 'A postal (PIN) code, or ALL for every postal code.'],
      ['start_date', 'First day of the discount, YYYY-MM-DD.'],
      ['end_date', 'Last day of the discount, YYYY-MM-DD. At most 364 days after the start.'],
      ['discount_pct', 'Discount percentage off the selling price: a number above 0 and below 100, e.g. 10 for 10% off.'],
      [],
      ['Notes', 'Only percentage discounts can be uploaded. Replace the example row on the Discounts sheet with your own.'],
      ['', 'Uploaded schemes are saved as drafts. Review them in Discount Schemes, then use them in Scenarios or commit them.'],
    ]);
    help['!cols'] = [{ wch: 14 }, { wch: 100 }];
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Discounts');
    XLSX.utils.book_append_sheet(book, help, 'Instructions');
    XLSX.writeFile(book, 'APRABot_discount_template.xlsx');
  }

  // A date cell as YYYY-MM-DD: an Excel date, or text as YYYY-MM-DD, DD-MM-YYYY or DD/MM/YYYY.
  function readDay(value) {
    if (typeof value === 'number' && XLSX.SSF?.parse_date_code) {
      const d = XLSX.SSF.parse_date_code(value);
      return d ? d.y + '-' + String(d.m).padStart(2, '0') + '-' + String(d.d).padStart(2, '0') : '';
    }
    const text = String(value ?? '').trim();
    let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    let y, mo, d;
    if (m) [, y, mo, d] = m;
    else if ((m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [, d, mo, y] = m;
    else return '';
    const date = new Date(Number(y), Number(mo) - 1, Number(d));
    return date.getMonth() === Number(mo) - 1 && date.getDate() === Number(d) ? isoDay(date) : '';
  }

  function showUploadResult(message, problems) {
    const box = get('scheme-upload-result');
    box.replaceChildren(message);
    box.classList.toggle('is-error', Boolean(problems?.length));
    if (problems?.length) {
      const list = document.createElement('ul');
      problems.slice(0, 15).forEach(text => { const li = document.createElement('li'); li.textContent = text; list.append(li); });
      if (problems.length > 15) { const li = document.createElement('li'); li.textContent = (problems.length - 15) + ' more…'; list.append(li); }
      box.append(list);
    }
    box.hidden = false;
  }

  function parseDiscountRows(rows) {
    const problems = [];
    const forecast = window.DATA?.id ? window.DATA.skus || {} : {};
    const byUpper = new Map(Object.keys(forecast).map(sku => [sku.toUpperCase(), sku]));
    const groups = new Map();
    rows.forEach((raw, index) => {
      const row = {};
      Object.keys(raw).forEach(key => { row[String(key).trim().toLowerCase().replace(/[\s%]+/g, '_').replace(/_+$/, '')] = raw[key]; });
      const line = index + 2;
      const cell = name => String(row[name] ?? '').trim();
      if (TEMPLATE_COLUMNS.every(name => !cell(name))) return; // blank row
      const code = cell('scheme_id').toUpperCase();
      const name = cell('scheme_name');
      const skuText = cell('sku');
      const sku = skuText.toUpperCase() === 'ALL' ? 'ALL' : byUpper.get(skuText.toUpperCase());
      const postal = cell('postal_code').toUpperCase() === 'ALL' ? 'ALL' : cell('postal_code').toUpperCase();
      const start = readDay(row.start_date), end = readDay(row.end_date);
      const pct = Number(String(row.discount_pct ?? row.discount ?? '').replace('%', '').trim());
      const fail = text => problems.push('Row ' + line + ': ' + text);
      if (!code || code.length > 80) return fail('enter a scheme_id of up to 80 characters.');
      if (!name || name.length > 120) return fail('enter a scheme_name of up to 120 characters.');
      if (!skuText) return fail('enter a SKU, or ALL.');
      if (!sku) return fail(skuText + ' is not in the approved forecast.');
      if (!/^(ALL|[A-Z0-9 -]{2,12})$/.test(postal)) return fail('enter a postal code, or ALL.');
      if (!start || !end) return fail('enter start_date and end_date as YYYY-MM-DD.');
      const days = (Date.parse(end) - Date.parse(start)) / 86400000;
      if (days < 0 || days >= 364) return fail('end_date must be on or after start_date, and within 364 days of it.');
      if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) return fail('discount_pct must be a number above 0 and below 100.');
      if (!groups.has(code)) groups.set(code, { code, name, scope: [] });
      const group = groups.get(code);
      if (group.name !== name) return fail('scheme ' + code + ' has more than one scheme_name.');
      group.scope.push({ sku, postal_code: postal, start_date: start, end_date: end, discount: Math.round(pct * 100) / 100 });
    });
    groups.forEach(group => {
      if (group.scope.length > MAX_LINES) problems.push('Scheme ' + group.code + ' has ' + group.scope.length + ' rows; the limit is ' + MAX_LINES + '.');
      const existing = schemes.find(scheme => scheme.code === group.code);
      if (existing?.status === 'committed') problems.push('Scheme ' + group.code + ' is committed. Withdraw it before uploading a new version.');
    });
    return { groups: [...groups.values()], problems };
  }

  async function uploadDiscounts(file) {
    if (typeof XLSX === 'undefined') { showUploadResult('The spreadsheet library did not load. Reload the page and try again.', ['']); return; }
    if (!window.DATA?.id) { showUploadResult('Approve a forecast first: uploaded SKUs are checked against it.', ['No approved forecast.']); return; }
    const button = get('scheme-upload');
    button.disabled = true;
    showUploadResult('Reading ' + file.name + '…');
    try {
      const book = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheetName = book.SheetNames.find(name => name.toLowerCase() === 'discounts') || book.SheetNames[0];
      const rows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { defval: '', raw: true });
      const { groups, problems } = parseDiscountRows(rows);
      if (problems.length) { showUploadResult('Nothing was saved. Fix these rows and upload again:', problems); return; }
      if (!groups.length) { showUploadResult('No discount rows were found. Use the template\'s Discounts sheet.', ['The file has no rows.']); return; }
      const failed = [];
      for (const [index, group] of groups.entries()) {
        showUploadResult('Saving scheme ' + (index + 1) + ' of ' + groups.length + '…');
        const existing = schemes.find(scheme => scheme.code === group.code);
        try {
          await request({ action: 'draft', code: group.code, name: group.name, mechanic: 'Percent off',
            scope: group.scope, version: existing?.version || 0 });
        } catch (error) {
          failed.push(group.code + ': ' + error.message);
        }
      }
      await load();
      const saved = groups.length - failed.length;
      const lines = groups.reduce((sum, group) => sum + group.scope.length, 0);
      if (failed.length) showUploadResult(saved + ' of ' + groups.length + ' schemes saved. These were not:', failed);
      else showUploadResult(saved + (saved === 1 ? ' scheme' : ' schemes') + ' (' + lines + ' rows) saved as drafts. Use them in Scenarios, or open one to commit it.');
    } catch (error) {
      showUploadResult('Could not read that file. Upload the .xlsx template, or a CSV with the same columns.', [error.message]);
    } finally {
      button.disabled = !canEdit;
      get('scheme-upload-file').value = '';
    }
  }

  get('scheme-template').onclick = downloadTemplate;
  get('scheme-upload').onclick = () => get('scheme-upload-file').click();
  get('scheme-upload-file').onchange = event => { const file = event.target.files[0]; if (file) uploadDiscounts(file); };

  get('scheme-new').onclick = () => open(null);
  get('scheme-close').onclick = close;
  get('scheme-add').onclick = () => {
    if (scopes.children.length >= 30) return;
    const row = addLine();
    refreshScopeControls();
    row.querySelector('select').focus();
  };
  form.elements.mechanic.addEventListener('change', refreshScopeControls);
  form.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !form.hasAttribute('aria-busy')) close();
  });
  get('scheme-search').oninput = render;
  get('scheme-filter').onchange = render;
  get('scheme-source').onchange = render;
  window.loadDiscountSchemes = load;
})();
