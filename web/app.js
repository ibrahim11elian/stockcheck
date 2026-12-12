'use strict';
/* Stockcheck browser client. Builds every view from server data; no inline styles (CSP). */

const byId = id => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_BYTES = 65536;

/* ---------- DOM helpers ---------- */
function h(tag, props, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') element.className = value;
    else if (key === 'text') element.textContent = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key in element && key !== 'list') element[key] = value;
    else element.setAttribute(key, value === true ? '' : value);
  }
  append(element, ...children);
  return element;
}
function fill(parent, ...children) { parent.replaceChildren(); return append(parent, ...children); }
function append(parent, ...children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return parent;
}
function s(tag, attrs, ...children) {
  const element = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) element.setAttribute(key, value);
  children.flat().forEach(child => element.append(child instanceof Node ? child : document.createTextNode(child)));
  return element;
}
const PATHS = {
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  cross: ['M6 6l12 12M18 6L6 18'],
  ret: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 4v7h-7'],
  chevron: ['M9 5l7 7-7 7'],
  back: ['M15 5l-7 7 7 7'],
  arrow: ['M4 12h16M14 6l6 6-6 6'],
  plus: ['M12 5v14M5 12h14'],
  equal: ['M5 10h14M5 14h14'],
  warn: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
  alert: ['M12 7.5v5.5', 'M12 16.5h.01'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
};
function icon(name, size = 16) {
  const svg = s('svg', {width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': name === 'check' ? '2.6' : '2.2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false'});
  if (name === 'alert') svg.append(s('circle', {cx: 12, cy: 12, r: 9}));
  PATHS[name].forEach(d => svg.append(s('path', {d})));
  return svg;
}

/* ---------- Formatting ---------- */
const dateFmt = new Intl.DateTimeFormat('en-GB', {timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric'});
const timeFmt = new Intl.DateTimeFormat('en-GB', {timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const parse = iso => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? null : date; };
const day = iso => { const d = parse(iso); return d ? dateFmt.format(d) : 'Unknown date'; };
const time = iso => { const d = parse(iso); return d ? timeFmt.format(d) : '--:--:--'; };
const stamp = iso => `${day(iso)}, ${time(iso)} UTC`;
const short = id => (id || '').slice(0, 8);
const signed = n => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const mono = (text, cls = '') => h('span', {class: `mono ${cls}`.trim(), text});
const absent = () => h('span', {class: 'absent', text: 'Absent'});
const qty = value => (value === null || value === undefined ? absent() : String(value));
function deltaOf(change) { return change.after - (change.before ?? 0); }
function deltaClass(n, kind) { return kind === 'new' ? 'd-new' : n > 0 ? 'd-up' : n < 0 ? 'd-down' : 'd-zero'; }
async function sha256(buffer) {
  if (!crypto.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/* ---------- Network ---------- */
async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {method: 'POST', body});
  let payload = {};
  try { payload = await response.json(); } catch { payload = {error: 'The server sent an unreadable reply.'}; }
  if (!response.ok) {
    const error = new Error(payload.error || 'Request failed.');
    error.status = response.status;
    error.details = payload;
    throw error;
  }
  return payload;
}

/* ---------- Shared state ---------- */
const state = {
  stage: 'file',      // file | errors | review | conflict | receipt
  file: null,          // {name, size, rows}
  proposal: null,      // {preview_id, changes, blank_lines, sha, prepared}
  previous: null,      // changes the operator reviewed before a fresh preview
  replaces: null,      // preview id this fresh preview replaced
  conflict: null,      // {code, conflicts, reviewed, previewId, at}
  receipt: null,
  inventory: [],
  recent: [],
  history: {sku: '', rows: [], cursor: null, loaded: false},
};
let busy = false;

function setStatus(message = '', kind = 'info') {
  const box = byId('status');
  box.className = message ? `status ${kind}` : 'status';
  box.textContent = message;
}
async function action(operation) {
  if (busy) return;
  busy = true;
  const origin = document.activeElement;
  const controls = [...document.querySelectorAll('button, input, select')].filter(control => !control.disabled);
  document.body.classList.add('busy');
  controls.forEach(control => { control.disabled = true; });
  try { await operation(); }
  catch (error) { setStatus(error.message, 'error'); }
  finally {
    busy = false;
    document.body.classList.remove('busy');
    controls.forEach(control => { if (control.isConnected) control.disabled = false; });
    if (origin && origin !== document.body && origin.isConnected && origin.getClientRects().length && !origin.disabled) origin.focus();
    else if (origin && origin !== document.body) focusHeading();
  }
}
function focusHeading() {
  const view = document.querySelector('.view:not([hidden]) h1');
  if (view) view.focus();
}

/* ---------- Stamps ---------- */
function bigStamp(iso, size = 168, animate = false) {
  const uid = `ring-${Math.random().toString(36).slice(2, 8)}`;
  const label = `Registered stamp: applied ${stamp(iso)}`;
  const svg = s('svg', {viewBox: '0 0 168 168', width: size, height: size, role: 'img', 'aria-label': label, class: `stamp${animate ? ' stamp-in' : ''}`});
  const group = s('g', {transform: 'rotate(-7 84 84)', opacity: '.94'});
  group.append(
    s('defs', {}, s('path', {id: uid, d: 'M 84,84 m -64,0 a 64,64 0 1,1 128,0 a 64,64 0 1,1 -128,0'})),
    s('circle', {cx: 84, cy: 84, r: 80, fill: 'none', stroke: 'currentColor', 'stroke-width': 3}),
    s('circle', {cx: 84, cy: 84, r: 75, fill: 'none', stroke: 'currentColor', 'stroke-width': 1}),
    s('circle', {cx: 84, cy: 84, r: 55, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4}),
    s('text', {'font-size': '10.5', 'font-weight': '700', 'letter-spacing': '1.6', fill: 'currentColor'},
      s('textPath', {href: `#${uid}`, textLength: '392'}, 'REGISTERED · STOCKCHECK · APPLIED IN FULL ·')),
    s('text', {x: 84, y: 83, 'text-anchor': 'middle', 'font-size': '14.5', 'font-weight': '700', fill: 'currentColor'}, day(iso).toUpperCase()),
    s('line', {x1: 54, y1: 92, x2: 114, y2: 92, stroke: 'currentColor', 'stroke-width': 1}),
    s('text', {x: 84, y: 108, 'text-anchor': 'middle', 'font-family': 'ui-monospace, Menlo, monospace', 'font-size': '11', 'font-weight': '600', fill: 'currentColor'}, `${time(iso)} UTC`));
  svg.append(group);
  return svg;
}
function compactStamp(iso, size = 112) {
  const [dd, mon, year] = day(iso).toUpperCase().split(' ');
  const svg = s('svg', {viewBox: '0 0 168 168', width: size, height: size, role: 'img', 'aria-label': `Registered stamp: applied ${stamp(iso)}`, class: 'stamp'});
  svg.append(s('g', {transform: 'rotate(-7 84 84)'},
    s('circle', {cx: 84, cy: 84, r: 80, fill: 'none', stroke: 'currentColor', 'stroke-width': 4}),
    s('circle', {cx: 84, cy: 84, r: 70, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-dasharray': '3 4'}),
    s('text', {x: 84, y: 80, 'text-anchor': 'middle', 'font-size': '30', 'font-weight': '700', fill: 'currentColor'}, `${dd} ${mon}`),
    s('text', {x: 84, y: 104, 'text-anchor': 'middle', 'font-size': '17', 'font-weight': '700', 'letter-spacing': '2', fill: 'currentColor'}, year || ''),
    s('text', {x: 84, y: 128, 'text-anchor': 'middle', 'font-family': 'ui-monospace, Menlo, monospace', 'font-size': '16', 'font-weight': '600', fill: 'currentColor'}, time(iso).slice(0, 5))));
  return svg;
}
function mark(iso, small = false) {
  const [dd, mon] = day(iso).toUpperCase().split(' ');
  return h('span', {class: `mark${small ? ' sm' : ''}`, 'aria-hidden': 'true'}, h('b', {text: dd}), h('i', {text: mon}));
}

/* ---------- Pieces shared by several views ---------- */
function statusTag(kind) {
  if (kind === 'changed') return h('span', {class: 'status-tag changed'}, icon('arrow', 14), 'Changed');
  if (kind === 'new') return h('span', {class: 'status-tag new'}, icon('plus', 14), 'New SKU');
  return h('span', {class: 'status-tag unchanged'}, icon('equal', 14), 'Unchanged');
}
function chips(items) {
  return h('ul', {class: 'chips', 'aria-label': 'Summary'}, items.filter(([n]) => n > 0).map(([n, text, cls]) => h('li', {class: cls, text: `${n} ${text}`})));
}
function counts(changes) {
  return {changed: changes.filter(c => c.kind === 'changed').length, added: changes.filter(c => c.kind === 'new').length,
    same: changes.filter(c => c.kind === 'unchanged').length};
}
function moreDetails(summary, rows) {
  return h('details', {class: 'more'}, h('summary', {text: summary}),
    h('dl', {}, rows.filter(([, v]) => v).map(([k, v]) => h('div', {}, h('dt', {text: k}), h('dd', {text: v})))));
}
function dl(rows, cls = 'dl') {
  return h('dl', {class: cls}, rows.filter(Boolean).map(([k, v]) => h('div', {}, h('dt', {text: k}), h('dd', {}, v))));
}
function table(headings, rows, cls = 't') {
  return h('div', {class: 'table-wrap'}, h('table', {class: cls},
    h('thead', {}, h('tr', {}, headings.map(([label, num]) => h('th', {scope: 'col', class: num ? 'num' : null}, label)))),
    h('tbody', {}, rows)));
}
function skuCell(sku, quiet = false) { return h('th', {scope: 'row', class: quiet ? 'quiet' : null, text: sku}); }
function steps(current) {
  const order = ['File', 'Review & confirm', 'Receipt'];
  const index = {file: 0, errors: 0, review: 1, conflict: 1, receipt: 2}[current];
  const list = byId('steps');
  list.replaceChildren();
  order.forEach((label, i) => {
    let item;
    if (i < index) item = h('li', {class: 'done'}, icon('check'), label);
    else if (i > index) item = h('li', {class: 'upcoming'}, h('span', {class: 'dot', 'aria-hidden': 'true'}), label);
    else if (current === 'errors') item = h('li', {class: 'error', 'aria-current': 'step'}, icon('cross'), `${label} · fix the file`);
    else if (current === 'conflict') item = h('li', {class: 'returned', 'aria-current': 'step'}, icon('ret', 18), `${label} · returned`);
    else if (current === 'receipt') item = h('li', {class: 'current', 'aria-current': 'step'}, h('span', {class: 'dot', 'aria-hidden': 'true'}), label);
    else item = h('li', {class: 'current', 'aria-current': 'step'}, h('span', {class: 'dot', 'aria-hidden': 'true'}), label);
    if (current === 'receipt' && i === 2) item = h('li', {class: 'done', 'aria-current': 'step'}, icon('check'), label);
    list.append(item);
    if (i < order.length - 1) list.append(h('li', {class: `sep${i < index || current === 'receipt' ? ' filled' : ''}`, 'aria-hidden': 'true'}));
  });
}

/* ---------- Side cards ---------- */
function liveCard(title, highlight = new Set(), refreshable = true) {
  const refreshButton = refreshable ? h('button', {class: 'icon-btn', type: 'button', 'aria-label': 'Refresh live inventory',
    onclick: () => action(async () => { await loadInventory(); renderImport(); setStatus('Live inventory reloaded.', 'info'); })}, icon('refresh', 18)) : null;
  const rows = state.inventory.map(row => h('tr', {class: highlight.has(row.sku) ? 'blue' : null},
    skuCell(row.sku), h('td', {class: 'num', text: String(row.quantity)})));
  const card = h('section', {class: 'side-card flush', 'aria-labelledby': 'live-title'},
    h('div', {class: 'side-head'}, h('div', {}, h('h2', {id: 'live-title', text: title}),
      h('span', {text: `${plural(state.inventory.length, 'SKU')} · read ${state.inventoryAt ? time(state.inventoryAt) : '—'} UTC`})), refreshButton),
    state.inventory.length ? table([['SKU'], ['Count', true]], rows) : h('p', {class: 'empty-line legend', text: 'No SKUs yet.'}));
  if (highlight.size) card.append(h('p', {class: 'legend'}, h('span', {class: 'swatch', 'aria-hidden': 'true'}), 'Changed by this receipt'));
  return card;
}
function recentCard() {
  const items = state.recent.map(row => h('li', {}, h('a', {href: `#receipt/${encodeURIComponent(row.preview_id)}`},
    mark(row.applied_at, true),
    h('span', {class: 'meta'}, h('span', {class: 'rid', text: short(row.receipt_id)}),
      `${day(row.applied_at)} · ${plural(row.changed_count + row.new_count, 'change')}`), icon('chevron'))));
  return h('section', {class: 'side-card', 'aria-labelledby': 'recent-title'},
    h('h2', {id: 'recent-title', text: 'Recent receipts'}),
    items.length ? h('ul', {class: 'recent'}, items) : h('p', {class: 'empty-line', text: 'No confirmed batches yet. Your first receipt appears here.'}),
    h('a', {href: '#history', class: 'btn-link', text: 'Open import history'}));
}
function textCard(title, ...body) {
  const id = `side-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`;
  return h('section', {class: 'side-card', 'aria-labelledby': id}, h('h2', {id, text: title}), body);
}

/* ---------- Import view ---------- */
function renderImport() {
  const stage = state.stage;
  steps(stage);
  const panel = byId('panel-stage');
  const side = byId('import-side');
  panel.replaceChildren();
  side.replaceChildren();
  byId('panel-file').hidden = stage !== 'file';
  byId('import-facts').hidden = true;
  byId('steps-aside').replaceChildren();
  const fileChip = state.file ? [mono(state.file.name), ` · ${state.file.size} bytes`] : [];

  if (stage === 'file') {
    title('Import a stock count', 'Upload a count, check every difference against live stock, then confirm the whole batch. Each CSV quantity replaces the current count.');
    side.append(liveCard('Live inventory'), recentCard());
  } else if (stage === 'errors') {
    title('Import a stock count', 'This file can’t be confirmed yet. Fix the rows below and inspect it again.');
    append(byId('steps-aside'), fileChip);
    panel.append(errorsPanel());
    const duplicate = state.errors.some(e => e.includes('Duplicate SKU'));
    side.append(liveCard('Live inventory'), duplicate
      ? textCard('How to fix duplicates', h('p', {text: 'Keep one row per SKU with the final counted quantity. Stockcheck never picks a row for you, because each quantity replaces the live count.'}))
      : textCard('What the file must look like', h('p', {text: 'Exact header sku,quantity, one row per SKU, whole numbers 0–1,000,000. SKUs match exactly, including case.'})));
  } else if (stage === 'review') {
    const fresh = Boolean(state.previous);
    if (fresh) {
      append(byId('steps-aside'), 'Fresh preview ', mono(short(state.proposal.preview_id)), ' · replaces ', mono(short(state.replaces)));
      title('Review the fresh preview', `Rebuilt from the same file against live stock at ${time(state.proposal.prepared)} UTC. ${movedRows().length ? 'Check the highlighted rows; they differ from what you approved before.' : 'Every count matches what you approved before.'}`);
    } else {
      append(byId('steps-aside'), fileChip, state.file ? ` · ${plural(state.proposal.changes.length, 'row')}` : '');
      title('Review proposed changes', `${state.file ? state.file.name : 'This file'} sets ${plural(state.proposal.changes.length, 'count')}. Live stock stays as it is until you confirm.`);
    }
    panel.append(reviewPanel());
    append(side, batchCard(), fresh ? null : textCard('What confirming does', h('ul', {},
      h('li', {text: 'Rechecks every SKU above, unchanged ones too, against what you reviewed.'}),
      h('li', {text: 'Writes all counts and the receipt together, or nothing at all.'}),
      h('li', {text: 'Sending it twice returns the same receipt. Nothing is applied twice.'}))));
  } else if (stage === 'conflict') {
    renderConflict(panel, side);
  } else if (stage === 'receipt') {
    const r = state.receipt;
    const changed = r.changes.length;
    title(state.repeat ? 'Same receipt returned' : 'Batch applied', state.repeat
      ? 'Stockcheck found this batch already applied and returned its saved receipt. No counts changed.'
      : `${plural(changed, 'count')} changed. The receipt was saved in the same step as the update, so you can reopen it from Import history at any time.`);
    panel.append(receiptArticle(r, {fresh: Boolean(state.previous), animate: !state.repeat, newImport: true}));
    side.append(liveCard('Live inventory now', new Set(r.changes.map(c => c.sku)), false),
      textCard('Prove it applied once', h('p', {text: 'Re-sending this confirmation returns this same receipt, with the same ID and time. Counts don’t change.'}),
        h('button', {class: 'btn-link', type: 'button', text: 'Re-send this confirmation', onclick: () => action(() => confirm(r.preview_id, true))})));
  }
}
function title(text, sub) {
  byId('import-title').textContent = text;
  byId('import-sub').textContent = sub;
  document.title = `Stockcheck · ${text}`;
}

function errorsPanel() {
  const rows = state.errors.map(message => {
    const match = /^Row (\d+): (.*)$/.exec(message);
    return h('tr', {}, h('td', {class: 'mono quiet', text: match ? match[1] : '—'}), h('td', {class: 'problem', text: match ? match[2] : message}));
  });
  const lineCount = new Set(state.errors.map(e => (/^Row (\d+)/.exec(e) || [])[1]).filter(Boolean)).size;
  const heading = lineCount ? `${plural(lineCount, 'row needs', 'rows need')} fixing before anything can be confirmed` : 'This file can’t be read as a stock count';
  return h('section', {class: 'card', 'aria-labelledby': 'blocked-title'},
    h('div', {class: 'band band-error', role: 'alert'}, icon('alert', 24),
      h('div', {}, h('h2', {id: 'blocked-title', text: heading}),
        h('p', {}, 'Any error blocks the whole file, and every occurrence of a duplicate SKU is blocked. Fix ', mono(state.file ? state.file.name : 'the file'), ' and inspect it again.'))),
    table([['Line'], ['Problem']], rows),
    h('div', {class: 'confirm-bar'},
      h('div', {class: 'confirm-text'}, h('strong', {text: 'Confirm batch'}), h('span', {text: 'Off until the file has no errors.'})),
      h('div', {class: 'confirm-actions'},
        h('button', {class: 'btn btn-secondary', type: 'button', text: 'Choose a corrected file', onclick: () => { resetToFile(); byId('file').click(); }}),
        h('button', {class: 'btn btn-primary', type: 'button', disabled: true, text: 'Confirm batch'}))));
}

function movedRows() {
  if (!state.previous) return [];
  const before = new Map(state.previous.map(row => [row.sku, row]));
  return state.proposal.changes.filter(row => {
    const prev = before.get(row.sku);
    return !prev || prev.before !== row.before || prev.kind !== row.kind;
  });
}
function confirmLabel() {
  const {changed, added} = counts(state.proposal.changes);
  const moved = movedRows();
  if (moved.length === 1) {
    const row = moved[0];
    return row.kind === 'unchanged' ? `Confirm batch · ${row.sku} now unchanged` : `Confirm batch · ${row.sku} ${signed(deltaOf(row))}`;
  }
  if (moved.length > 1) return `Confirm batch · ${moved.length} counts moved`;
  return changed + added ? `Confirm ${plural(changed + added, 'change')}` : 'Confirm batch · no changes';
}
function reviewPanel() {
  const fresh = Boolean(state.previous);
  const previous = new Map((state.previous || []).map(row => [row.sku, row]));
  const moved = new Set(movedRows().map(row => row.sku));
  const c = counts(state.proposal.changes);
  const rows = state.proposal.changes.map(row => {
    const prev = previous.get(row.sku);
    const isMoved = moved.has(row.sku);
    const delta = deltaOf(row);
    const quiet = row.kind === 'unchanged';
    const liveCell = isMoved && prev
      ? h('td', {class: 'num', 'data-label': 'Live now'}, h('span', {class: 'was'}, h('span', {class: 'big', text: row.before ?? 'Absent'}), h('small', {}, 'was ', h('span', {text: prev.before ?? 'absent'}))))
      : h('td', {class: `num${quiet ? ' quiet' : ''}`, 'data-label': 'Live now'}, qty(row.before));
    const deltaText = row.kind === 'unchanged' ? '0' : signed(delta);
    const deltaCell = isMoved && prev
      ? h('td', {class: 'num', 'data-label': 'Difference'}, h('span', {class: 'was'}, h('span', {class: deltaClass(delta, row.kind), text: deltaText}),
        h('small', {}, 'was ', h('span', {text: prev.kind === 'unchanged' ? '0' : signed(deltaOf(prev))}))))
      : h('td', {class: `num ${deltaClass(delta, row.kind)}`, 'data-label': 'Difference', text: deltaText});
    const cells = [skuCell(row.sku, quiet),
      h('td', {class: 'tag'}, isMoved ? h('span', {class: 'status-tag moved'}, icon('warn'), 'Count moved') : statusTag(row.kind)),
      liveCell,
      h('td', {class: `num big${quiet ? ' quiet' : ''}`, 'data-label': 'CSV count', text: String(row.after)}),
      deltaCell];
    return h('tr', {class: isMoved ? 'hl' : null}, cells);
  });
  const chipItems = [[moved.size, moved.size === 1 ? 'differs from last review' : 'differ from last review', 'chip-moved'],
    [c.changed, 'changed', 'chip-changed'], [c.added, 'new', 'chip-new'], [c.same, 'unchanged', 'chip-unchanged']];
  const card = h('section', {class: 'card', 'aria-labelledby': 'diff-title'});
  if (fresh) card.append(h('div', {class: 'band band-info', role: 'status'}, icon('refresh', 18),
    h('span', {text: moved.size ? 'Your earlier approval doesn’t carry over. Check the highlighted rows, then confirm this preview.' : 'Nothing moved since your last review. You still confirm this preview yourself.'})));
  const explain = fresh && moved.size
    ? `${[...moved].map(sku => { const row = state.proposal.changes.find(r => r.sku === sku); return `${sku} now ${row.kind === 'unchanged' ? 'stays unchanged' : `changes by ${signed(deltaOf(row))}`}`; }).join('; ')}. The button names that change so you confirm it on purpose.`
    : 'There’s no undo: to reverse it later, import a corrective count. If any of these SKUs is edited before you confirm, nothing is applied.';
  append(card,
    h('div', {class: 'card-head row'}, h('h2', {id: 'diff-title', text: fresh ? 'Every row, checked again' : 'Every row in this file'}), chips(chipItems)),
    table([['SKU'], ['Status'], ['Live now', true], ['CSV count', true], ['Difference', true]], rows, 't cards'),
    h('div', {class: 'confirm-bar'},
      h('div', {class: 'confirm-text'}, h('strong', {text: fresh ? 'Confirm the batch as it stands now' : `Confirm all ${plural(state.proposal.changes.length, 'row')} as one batch`}), h('span', {text: explain})),
      h('div', {class: 'confirm-actions'},
        h('button', {class: 'btn btn-secondary', type: 'button', text: 'Discard batch', onclick: () => { resetToFile(); setStatus('Batch discarded. Nothing was applied.', 'info'); focusHeading(); }}),
        h('button', {id: 'confirm', class: 'btn btn-primary', type: 'button', text: confirmLabel(), onclick: () => action(() => confirm(state.proposal.preview_id))}))));
  return card;
}
function batchCard() {
  const p = state.proposal;
  const shaLine = p.sha ? h('span', {}, mono(`${p.sha.slice(0, 8)}…`), state.previous ? [' ', h('span', {class: 'status-tag new'}, icon('check'), 'Same file as your upload')] : null) : 'Not available';
  return h('section', {class: 'side-card', 'aria-labelledby': 'batch-title'}, h('h2', {id: 'batch-title', text: 'Batch details'}),
    dl([state.file ? ['Source file', mono(`${state.file.name} · ${state.file.size} bytes`)] : null,
      ['Fingerprint (SHA-256)', shaLine],
      ['Preview', mono(short(p.preview_id))],
      state.replaces ? ['Replaces', h('span', {}, mono(short(state.replaces)), state.conflict ? `, returned at ${time(state.conflict.at)}` : '')] : null,
      ['Prepared', stamp(p.prepared)],
      p.blank_lines !== null && p.blank_lines !== undefined ? ['Blank lines ignored', String(p.blank_lines)] : null]),
    moreDetails('Full fingerprint and preview ID', [['Source SHA-256', p.sha], ['Preview ID', p.preview_id]]));
}

/* Conflict, returned with nothing applied */
const REASON = {
  version_changed: c => (c.live.quantity === c.reviewed.quantity ? `Edited · count still ${c.live.quantity}` : `Edited · moved ${signed(c.live.quantity - c.reviewed.quantity)}`),
  created: c => `Created · now ${c.live.quantity}`,
  missing: () => 'Removed · now absent',
  replaced: () => 'Replaced · new record',
};
const VERB = {version_changed: 'was edited', created: 'was created', missing: 'was removed', replaced: 'was replaced'};
function renderConflict(panel, side) {
  const k = state.conflict;
  append(byId('steps-aside'), 'Preview ', mono(short(k.previewId)), ` · attempted ${stamp(k.at)}`);
  if (k.code === 'proposal_superseded') {
    title('This preview was replaced', 'You confirmed from an older preview. A fresh one was already generated from it, so this one can’t be applied.');
    panel.append(h('section', {class: 'card', 'aria-labelledby': 'sup-title'}, h('div', {class: 'empty'},
      h('span', {class: 'slip'}, icon('ret', 18), 'Preview closed · nothing applied'),
      h('h2', {id: 'sup-title', text: 'Open the newest preview to see today’s counts'}),
      h('p', {text: 'Stockcheck keeps every preview as it was. Load the saved successor, check its rows, then confirm it yourself.'}),
      h('div', {class: 'actions'},
        h('button', {class: 'btn btn-primary', type: 'button', onclick: () => action(refreshProposal)}, icon('refresh', 18), 'Open the newest preview'),
        h('button', {class: 'btn btn-secondary', type: 'button', text: 'Discard batch', onclick: () => { resetToFile(); setStatus('Batch discarded. Nothing was applied.', 'info'); }})))));
    side.append(liveCard('Live inventory'));
    return;
  }
  const conflicts = k.conflicts;
  const one = conflicts.length === 1 ? conflicts[0] : null;
  title('Nothing was applied', one
    ? `${one.sku} ${VERB[one.reason]} after you reviewed this batch, so Stockcheck stopped before writing anything.`
    : `${conflicts.length} SKUs changed after you reviewed this batch, so Stockcheck stopped before writing anything.`);
  const facts = byId('import-facts');
  facts.replaceChildren(...['Live stock untouched', 'No receipt created', 'This preview is closed'].map(text => h('li', {}, icon('check'), text)));
  facts.hidden = false;

  const byConflict = new Map(conflicts.map(c => [c.sku, c]));
  const reviewed = k.reviewed || [];
  const ordered = [...reviewed.filter(r => byConflict.has(r.sku)), ...reviewed.filter(r => !byConflict.has(r.sku))];
  const seen = new Set(ordered.map(r => r.sku));
  conflicts.filter(c => !seen.has(c.sku)).forEach(c => ordered.unshift({sku: c.sku, before: c.reviewed.quantity, after: c.requested}));
  const rows = ordered.map(row => {
    const c = byConflict.get(row.sku);
    const live = c ? (c.live.present ? c.live.quantity : null) : row.before;
    const reviewedQty = c ? (c.reviewed.present ? c.reviewed.quantity : null) : row.before;
    return h('tr', {}, skuCell(row.sku),
      h('td', {class: 'num'}, qty(reviewedQty)),
      h('td', {class: `num${c && live !== reviewedQty ? ' moved-val' : ''}`}, qty(live)),
      h('td', {class: 'num', text: String(c ? c.requested : row.after)}),
      h('td', {}, c ? h('span', {class: 'reason', text: REASON[c.reason](c)}) : h('span', {class: 'reason-ok', text: 'No change'})));
  });

  const card = h('section', {class: 'card', 'aria-labelledby': 'moved-title'},
    h('div', {class: 'band band-amber', role: 'alert'}, h('span', {class: 'slip'}, icon('ret', 18), 'Returned · nothing applied'),
      h('span', {text: `${conflicts.length} of ${plural(reviewed.length || conflicts.length, 'SKU')} changed since your review`})));
  if (one) card.append(spotlight(one));
  else card.append(h('div', {class: 'spot-wrap'}, h('h2', {id: 'moved-title', text: 'Several SKUs changed, so they’re pinned to the top'}),
    h('p', {class: 'muted', text: 'Each row says what happened. The CSV is the same; only live stock moved.'})));
  append(card,
    h('h3', {class: 'sub-h', text: 'Every row in this batch'}),
    table([['SKU'], ['Reviewed', true], ['Live now', true], ['CSV', true], ['Since review']], rows),
    h('div', {class: 'confirm-bar'},
      h('div', {class: 'confirm-text'}, h('strong', {text: 'Re-check against live stock'}),
        h('span', {}, 'Builds a fresh preview from the same CSV', state.proposal && state.proposal.sha ? [' (', mono(state.proposal.sha.slice(0, 8)), ')'] : '', ', with no re-upload. You review the new numbers and confirm again.')),
      h('div', {class: 'confirm-actions'},
        h('button', {class: 'btn btn-secondary', type: 'button', text: 'Discard batch', onclick: () => { resetToFile(); setStatus('Batch discarded. Nothing was applied.', 'info'); focusHeading(); }}),
        h('button', {class: 'btn btn-primary', type: 'button', onclick: () => action(refreshProposal)}, icon('refresh', 18), 'Generate fresh preview'))));
  panel.append(card);
  side.append(textCard('Why a batch comes back',
    h('p', {text: 'A batch applies only if every SKU in it is exactly as you reviewed it. Applying part of it would leave stock half-updated.'}),
    h('dl', {class: 'reasons'},
      [['Edited since review', 'Its count was changed, even if it ended where it started.'], ['Created since review', 'A SKU this batch would add now exists.'],
        ['Removed since review', 'A SKU you reviewed no longer exists.'], ['Replaced since review', 'It was removed and added again as a new record.']]
        .map(([dt, dd]) => h('div', {}, h('dt', {text: dt}), h('dd', {text: dd}))))));
}
function spotlight(c) {
  const reviewedQty = c.reviewed.present ? c.reviewed.quantity : null;
  const liveQty = c.live.present ? c.live.quantity : null;
  const moved = liveQty !== reviewedQty;
  const big = value => (value === null ? h('dd', {class: 'word', text: 'Absent'}) : h('dd', {text: String(value)}));
  const oldDelta = c.requested - (reviewedQty ?? 0);
  const newDelta = c.requested - (liveQty ?? 0);
  const sentence = oldDelta === newDelta
    ? h('p', {}, 'Applying the CSV now would still change ', mono(c.sku), ' by ', h('strong', {class: 'mono', text: signed(newDelta)}), ', but its record changed, so you review it again.')
    : h('p', {}, 'Applying the CSV now would change ', mono(c.sku), ' by ', h('strong', {class: 'mono', text: signed(newDelta)}), ', not the ', mono(signed(oldDelta)), ' you approved.');
  return h('div', {}, h('div', {class: 'spot-wrap'}, h('h2', {id: 'moved-title', text: 'What changed since your review'}),
    h('p', {class: 'muted', text: 'The CSV is the same. Only live stock changed.'})),
  h('div', {class: 'spot'},
    h('div', {class: 'spot-head'}, mono(c.sku), h('span', {class: 'reason', text: REASON[c.reason](c)})),
    h('dl', {},
      h('div', {}, h('dt', {text: 'You reviewed'}), big(reviewedQty), state.proposal ? h('span', {class: 'foot-note', text: `at ${time(state.proposal.prepared)}`}) : null),
      h('div', {class: moved ? 'moved' : null}, h('dt', {text: 'Live now'}), big(liveQty), moved ? h('span', {class: 'tag', text: liveQty === null || reviewedQty === null ? 'Changed' : `Moved ${signed(liveQty - reviewedQty)}`}) : h('span', {class: 'foot-note', text: 'Same count, new edit'})),
      h('div', {}, h('dt', {text: 'CSV proposes'}), big(c.requested), h('span', {class: 'foot-note', text: 'Same file'}))),
    sentence));
}

/* Receipt article, used after confirming and when reopened from history */
function receiptArticle(r, {fresh = false, animate = false, newImport = false} = {}) {
  const rows = r.changes.map(c => {
    const delta = deltaOf(c);
    return h('tr', {class: state.history.sku && c.sku === state.history.sku && !newImport ? 'hl' : null}, skuCell(c.sku),
      h('td', {class: 'num quiet', 'data-label': 'Before'}, qty(c.before)),
      h('td', {class: 'num big', 'data-label': 'After', text: String(c.after)}),
      h('td', {class: `num ${deltaClass(delta, c.kind)}`, 'data-label': 'Change', text: c.kind === 'new' ? `${signed(delta)} · created` : signed(delta)}));
  });
  const link = `${location.origin}/#receipt/${encodeURIComponent(r.preview_id)}`;
  return h('article', {class: 'card', 'aria-labelledby': 'rcpt-title'},
    h('div', {class: 'receipt-top'},
      h('div', {class: 'receipt-facts'},
        h('div', {class: 'receipt-id'}, h('h2', {id: 'rcpt-title', text: 'Receipt'}), mono(short(r.receipt_id))),
        dl([['Applied', stamp(r.applied_at)],
          newImport ? ['Confirmed from', fresh ? 'Fresh preview, after a returned batch' : 'First preview of this file'] : ['Changes', `${plural(r.changes.length, 'SKU')} changed, ${r.unchanged_count} unchanged`],
          ['Fingerprint (SHA-256)', r.source_sha256 ? mono(`${r.source_sha256.slice(0, 8)}…`) : 'Not recorded'],
          ['Preview', mono(short(r.preview_id))]], 'dl2')),
      h('div', {class: 'stamp-slot'}, bigStamp(r.applied_at, 168, animate))),
    h('h3', {class: 'sub-h', text: 'Applied changes'}),
    r.changes.length ? table([['SKU'], ['Before', true], ['After', true], ['Change', true]], rows, 't cards') : h('p', {class: 'receipt-note', text: 'No counts changed in this batch.'}),
    h('p', {class: 'receipt-note', text: r.unchanged_count ? `Plus ${plural(r.unchanged_count, 'SKU')} checked and left unchanged.` : 'Every SKU in the file was changed or created.'}),
    h('div', {class: 'receipt-more'}, moreDetails('Full receipt ID, fingerprint and preview ID', [['Receipt ID', r.receipt_id], ['Source SHA-256', r.source_sha256], ['Preview ID', r.preview_id]])),
    h('div', {class: 'receipt-actions'},
      h('div', {class: 'link-box'}, icon('link'), h('span', {text: link})),
      h('button', {class: 'btn btn-secondary', type: 'button', text: 'Copy link', onclick: event => copyLink(link, event.currentTarget)}),
      newImport ? h('button', {class: 'btn btn-primary', type: 'button', text: 'Start a new import', onclick: () => { resetToFile(); focusHeading(); }}) : null));
}
async function copyLink(link, button) {
  try {
    await navigator.clipboard.writeText(link);
    button.textContent = 'Link copied';
    setTimeout(() => { if (button.isConnected) button.textContent = 'Copy link'; }, 2000);
  } catch {
    setStatus(`Copy this link: ${link}`, 'info');
  }
}

/* ---------- Import actions ---------- */
function resetToFile() {
  Object.assign(state, {stage: 'file', proposal: null, previous: null, replaces: null, conflict: null, receipt: null, repeat: false, errors: []});
  byId('file').value = '';
  state.file = null;
  showFile();
  renderImport();
}
function showFile() {
  const file = byId('file').files[0];
  byId('file-name').textContent = file ? file.name : 'No file chosen';
  byId('file-info').textContent = file ? `${file.size} bytes · ${file.size > MAX_BYTES ? 'too large, the limit is 64 KiB' : 'ready to inspect'}` : 'Choose a CSV or drop it here.';
  byId('file-label').textContent = file ? 'Choose another file' : 'Choose file';
}
async function inspect() {
  const file = byId('file').files[0];
  if (!file) throw new Error('Choose a CSV file first.');
  if (file.size > MAX_BYTES) throw new Error('This file is over 64 KiB. Split it into smaller counts.');
  setStatus('Checking the CSV against live stock…', 'info');
  const buffer = await file.arrayBuffer();
  const [proposal, sha] = await Promise.all([request('/api/preview', buffer), sha256(buffer)]);
  state.file = {name: file.name, size: file.size};
  await loadInventory();
  if (proposal.errors.length) {
    Object.assign(state, {stage: 'errors', errors: proposal.errors, proposal: null});
    setStatus('');
  } else {
    Object.assign(state, {stage: 'review', previous: null, replaces: null, conflict: null,
      proposal: {preview_id: proposal.preview_id, changes: proposal.changes, blank_lines: proposal.blank_lines, sha, prepared: new Date().toISOString()}});
    setStatus('');
  }
  renderImport();
  focusHeading();
}
async function confirm(id, repeat = false) {
  try {
    const receipt = await request('/api/apply', JSON.stringify({preview_id: id}));
    Object.assign(state, {stage: 'receipt', receipt, repeat: repeat || false});
    await Promise.all([loadInventory(), loadRecent()]);
    state.history.loaded = false;
    setStatus(repeat ? 'Same receipt returned. Nothing was applied twice.' : 'Batch confirmed. Receipt saved with the inventory update.', 'success');
    renderImport();
    if (!repeat) focusHeading();
  } catch (error) {
    if (error.status === 409 && ['stale_proposal', 'proposal_superseded'].includes(error.details.code)) {
      state.conflict = {code: error.details.code, conflicts: error.details.conflicts || [], reviewed: state.proposal ? state.proposal.changes : [], previewId: id, at: new Date().toISOString()};
      state.stage = 'conflict';
      await loadInventory();
      setStatus('');
      renderImport();
      focusHeading();
      return;
    }
    throw error;
  }
}
async function refreshProposal() {
  const k = state.conflict;
  const result = await request(`/api/previews/${encodeURIComponent(k.previewId)}/refresh`, '{}');
  if (result.state === 'superseded') {
    state.conflict = {...k, code: 'proposal_superseded', previewId: result.preview_id};
    setStatus('That fresh preview was itself refreshed again. Open the newest one; nothing was applied.', 'info');
    renderImport();
    return;
  }
  if (result.state === 'applied') {
    Object.assign(state, {stage: 'receipt', receipt: result.receipt, repeat: true});
    await Promise.all([loadInventory(), loadRecent()]);
    setStatus('This batch was already applied in another tab. Its saved receipt is shown; nothing was applied twice.', 'info');
    renderImport();
    focusHeading();
    return;
  }
  const previous = k.reviewed && k.reviewed.length ? k.reviewed : (state.proposal ? state.proposal.changes : []);
  Object.assign(state, {stage: 'review', previous, replaces: result.refreshed_from || k.previewId,
    proposal: {preview_id: result.preview_id, changes: result.changes, blank_lines: null, sha: result.source_sha256 || (state.proposal && state.proposal.sha), prepared: new Date().toISOString()}});
  await loadInventory();
  setStatus('');
  renderImport();
  focusHeading();
}

/* ---------- Data loading ---------- */
async function loadInventory() {
  state.inventory = await request('/api/inventory');
  state.inventoryAt = new Date().toISOString();
  updateKnownSkus();
}
async function loadRecent() {
  state.recent = (await request('/api/receipts?limit=3')).receipts;
}
function updateKnownSkus() {
  const known = new Set(state.inventory.map(row => row.sku));
  state.history.rows.forEach(row => (row.changes || []).forEach(c => known.add(c.sku)));
  byId('known-skus').replaceChildren(...[...known].sort().map(sku => h('option', {value: sku})));
  state.knownSkus = known;
}

/* ---------- History view ---------- */
async function loadHistory(sku = state.history.sku, cursor = null) {
  const query = new URLSearchParams();
  if (sku) query.set('sku', sku);
  if (cursor) query.set('cursor', cursor);
  const page = await request(`/api/receipts?${query}`);
  const h0 = state.history;
  h0.rows = cursor ? h0.rows.concat(page.receipts) : page.receipts;
  h0.cursor = page.next_cursor;
  h0.sku = sku;
  h0.loaded = true;
  updateKnownSkus();
}
function historyHash(sku) { return sku ? `#history?sku=${encodeURIComponent(sku)}` : '#history'; }
function renderHistory() {
  const {rows, sku, cursor} = state.history;
  byId('history-sku').value = sku;
  byId('history-clear').hidden = !sku;
  document.title = 'Stockcheck · Import history';
  const summary = byId('history-summary');
  summary.replaceChildren();
  const body = byId('history-body');
  body.replaceChildren();
  if (!rows.length && !sku) {
    body.append(h('div', {class: 'empty'}, emptyMark(), h('h2', {text: 'No receipts yet'}),
      h('p', {text: 'Each batch you confirm is entered here with its stamped receipt: what changed, when, and the fingerprint of its file.'}),
      h('a', {class: 'btn btn-primary', href: '#import', text: 'Import a stock count'})));
    return;
  }
  if (!rows.length) {
    const near = [...(state.knownSkus || [])].filter(k => k !== sku && k.toLowerCase() === sku.toLowerCase());
    body.append(h('div', {class: 'empty', role: 'status'},
      h('h2', {}, 'No receipts include ', mono(sku)),
      h('p', {}, near.length ? ['SKUs are case-sensitive, so ', mono(sku), ' and ', mono(near[0]), ' are different SKUs. Stockcheck never guesses between them.'] : 'No confirmed batch had this exact SKU in its file. Check the spelling and case.'),
      h('div', {class: 'actions'}, near.map(k => h('a', {class: 'btn btn-primary', href: historyHash(k)}, 'Filter by ', mono(k))),
        h('a', {class: 'btn btn-secondary', href: '#history', text: 'Clear filter'}))));
    return;
  }
  append(summary, sku ? [`${plural(rows.length, 'receipt')}${cursor ? ' so far' : ''} include `, mono(sku)] : `${plural(rows.length, 'receipt')}${cursor ? ' so far' : ''}, newest first`);
  const headings = [['Applied (UTC)'], ['Receipt']];
  if (sku) headings.push([`${sku} in this batch`]);
  headings.push(['Changed SKUs'], ['Unchanged', true], ['Source'], [h('span', {class: 'sr-only', text: 'Open'})]);
  const tableRows = rows.map(row => {
    const changedList = (row.changes || []).map(c => c.sku);
    const skusCell = h('td', {class: 'skus c-skus'}, changedList.length
      ? changedList.slice(0, 4).flatMap((name, i) => [i ? ', ' : '', name === sku ? h('mark', {text: name}) : name]).concat(changedList.length > 4 ? ` +${changedList.length - 4}` : '')
      : h('span', {class: 'absent', text: 'None'}));
    const cells = [h('td', {class: 'c-when'}, h('span', {class: 'when'}, mark(row.applied_at), h('span', {}, h('strong', {text: day(row.applied_at)}), mono(`${time(row.applied_at)} UTC`)))),
      h('td', {class: 'mono strong c-id', text: short(row.receipt_id)})];
    if (sku) cells.push(h('td', {class: 'c-match'}, matchCell(row.match)));
    cells.push(skusCell, h('td', {class: 'num quiet c-unch', text: String(row.unchanged_count)}),
      h('td', {class: 'mono quiet c-src', text: row.source_sha256 ? `${row.source_sha256.slice(0, 8)}…` : '—'}),
      h('td', {class: 'num c-open'}, h('a', {class: 'icon-btn', href: `#receipt/${encodeURIComponent(row.preview_id)}`, 'aria-label': `Open receipt ${short(row.receipt_id)} from ${day(row.applied_at)}`}, icon('chevron'))));
    return h('tr', {}, cells);
  });
  body.append(h('div', {class: 'table-wrap'}, h('table', {class: 't history-table'},
    h('thead', {}, h('tr', {}, headings.map(([label, num], i) => h('th', {scope: 'col', class: num ? 'num' : null, 'aria-sort': i === 0 ? 'descending' : null}, label)))),
    h('tbody', {}, tableRows))));
  const foot = h('div', {class: 'list-foot'});
  if (cursor) foot.append(h('button', {class: 'btn btn-secondary', type: 'button', onclick: () => action(async () => {
    await loadHistory(sku, cursor); renderHistory(); setStatus('Older receipts loaded.', 'info');
  })}, 'Load older receipts'));
  else foot.append(h('span', {text: sku ? `That’s every receipt that includes ${sku}.` : 'That’s every receipt.'}));
  if (sku) foot.append(h('a', {href: '#history', text: 'Show all receipts'}));
  body.append(foot);
}
function matchCell(match) {
  if (!match) return '—';
  if (match.kind === 'unchanged') return h('span', {class: 'reason-ok'}, 'Checked · unchanged at ', mono(String(match.after)));
  const delta = match.after - (match.before ?? 0);
  return h('span', {class: 'delta'}, h('span', {class: 'from', text: match.before === null ? 'Absent' : String(match.before)}), h('span', {class: 'from', text: '→'}),
    h('strong', {text: String(match.after)}), h('small', {class: deltaClass(delta, match.kind), text: signed(delta)}));
}
function emptyMark() {
  return s('svg', {width: 88, height: 88, viewBox: '0 0 168 168', 'aria-hidden': 'true', class: 'empty-mark'},
    s('circle', {cx: 84, cy: 84, r: 78, fill: 'none', stroke: 'currentColor', 'stroke-width': 3, 'stroke-dasharray': '10 8'}),
    s('circle', {cx: 84, cy: 84, r: 50, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-dasharray': '6 6'}),
    s('path', {d: 'M64 86h40', stroke: 'currentColor', 'stroke-width': 4, 'stroke-linecap': 'round'}));
}

/* ---------- Reopened receipt view ---------- */
async function renderReceiptView(previewId) {
  const main = byId('receipt-main');
  const side = byId('receipt-side');
  const crumbs = byId('crumbs');
  main.replaceChildren(h('section', {class: 'card'}, h('div', {class: 'empty'}, h('span', {class: 'skeleton'}), h('p', {text: 'Loading the saved receipt…'}))));
  side.replaceChildren();
  byId('receipt-nav').replaceChildren();
  let receipt;
  try {
    receipt = await request(`/api/receipts/${encodeURIComponent(previewId)}`);
  } catch (error) {
    byId('receipt-view-title').textContent = error.status === 404 ? 'Receipt not found' : 'Receipt unavailable';
    byId('receipt-view-sub').textContent = error.status === 404 ? 'No confirmed batch has this ID. It may be a preview that was never applied.' : error.message;
    crumbs.replaceChildren(h('li', {}, h('a', {href: '#history', text: 'Import history'})));
    main.replaceChildren(h('section', {class: 'card'}, h('div', {class: 'empty'}, h('a', {class: 'btn btn-primary', href: '#history', text: 'Back to import history'}))));
    return;
  }
  const sku = state.history.sku;
  const inList = state.history.rows.findIndex(row => row.preview_id === previewId);
  fill(crumbs, h('li', {}, h('a', {href: '#history', text: 'Import history'})),
    sku && inList >= 0 ? [h('li', {'aria-hidden': 'true', text: '/'}), h('li', {}, h('a', {href: historyHash(sku)}, 'SKU ', mono(sku)))] : null,
    h('li', {'aria-hidden': 'true', text: '/'}), h('li', {'aria-current': 'page'}, mono(short(receipt.receipt_id))));
  byId('receipt-view-title').textContent = `Receipt from ${day(receipt.applied_at)}`;
  byId('receipt-view-sub').textContent = 'Read back from the database. It’s the same record that was shown when this batch was confirmed.';
  document.title = `Stockcheck · Receipt ${short(receipt.receipt_id)}`;
  main.replaceChildren(receiptArticle(receipt));
  if (inList >= 0) {
    const rows = state.history.rows;
    const scope = sku ? ` for ${sku}` : '';
    const newer = rows[inList - 1];
    const older = rows[inList + 1];
    fill(byId('receipt-nav'),
      newer ? h('a', {class: 'btn btn-secondary', href: `#receipt/${encodeURIComponent(newer.preview_id)}`}, icon('back', 14), `Newer${scope}`) : null,
      older ? h('a', {class: 'btn btn-secondary', href: `#receipt/${encodeURIComponent(older.preview_id)}`}, `Older${scope}`, icon('chevron', 14)) : null);
    if (sku) {
      const trail = rows.map((row, i) => {
        const m = row.match;
        const change = m ? (m.kind === 'unchanged' ? `${m.after} (unchanged)` : `${m.before ?? 'Absent'} → ${m.after}`) : '';
        return i === inList
          ? h('li', {'aria-current': 'true'}, h('span', {}, h('span', {text: day(row.applied_at).replace(/ \d{4}$/, '')}), h('span', {}, mono(short(row.receipt_id)), ' · viewing'), mono(change)))
          : h('li', {}, h('a', {href: `#receipt/${encodeURIComponent(row.preview_id)}`}, h('span', {class: 'day', text: day(row.applied_at).replace(/ \d{4}$/, '')}), h('span', {class: 'rid', text: short(row.receipt_id)}), mono(change)));
      });
      const gap = gapNote(rows, sku);
      side.append(h('section', {class: 'side-card', 'aria-labelledby': 'trail-title'},
        h('div', {}, h('h2', {id: 'trail-title'}, mono(sku), ' across receipts'), h('span', {class: 'muted', text: 'Newest first'})),
        h('ol', {class: 'trail'}, trail), gap));
    }
  }
}
function gapNote(rows, sku) {
  for (let i = 0; i < rows.length - 1; i += 1) {
    const newer = rows[i].match;
    const older = rows[i + 1].match;
    if (newer && older && newer.before !== null && newer.before !== older.after) {
      return h('p', {class: 'notice'}, icon('warn'), h('span', {}, `${sku} was ${older.after} after ${short(rows[i + 1].receipt_id)} but ${newer.before} before ${short(rows[i].receipt_id)}. That edit happened outside an import.`));
    }
  }
  return null;
}

/* ---------- Routing ---------- */
async function route() {
  const hash = location.hash || '#import';
  const receiptMatch = /^#receipt\/(.+)$/.exec(hash);
  const historyMatch = /^#history(?:\?(.*))?$/.exec(hash);
  const view = receiptMatch ? 'receipt' : historyMatch ? 'history' : 'import';
  for (const name of ['import', 'history', 'receipt']) byId(`view-${name}`).hidden = name !== view;
  byId('nav-import').setAttribute('aria-current', view === 'import' ? 'page' : 'false');
  byId('nav-history').setAttribute('aria-current', view === 'import' ? 'false' : 'page');
  if (view === 'import') {
    renderImport();
    return;
  }
  if (view === 'history') {
    const sku = new URLSearchParams(historyMatch[1] || '').get('sku') || '';
    await action(async () => {
      if (!state.history.loaded || sku !== state.history.sku) await loadHistory(sku);
      renderHistory();
    });
    return;
  }
  await action(async () => {
    if (!state.history.loaded) await loadHistory(state.history.sku);
    await renderReceiptView(decodeURIComponent(receiptMatch[1]));
  });
}

/* ---------- Wiring ---------- */
function initApp() {
  byId('local-origin').textContent = location.host;
  byId('file').addEventListener('change', () => {
    showFile();
    if (state.stage !== 'file') resetStageKeepFile();
    setStatus('');
  });
  const drop = byId('drop');
  drop.addEventListener('dragover', event => { event.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', event => {
    event.preventDefault();
    drop.classList.remove('over');
    if (event.dataTransfer.files.length) { byId('file').files = event.dataTransfer.files; showFile(); }
  });
  byId('inspect').addEventListener('click', () => action(inspect));
  byId('history-form').addEventListener('submit', event => {
    event.preventDefault();
    const sku = byId('history-sku').value;
    const target = historyHash(sku);
    if (location.hash === target) { state.history.loaded = false; route(); } else location.hash = target;
  });
  byId('history-sku').addEventListener('input', () => { byId('history-clear').hidden = !byId('history-sku').value; });
  byId('history-clear').addEventListener('click', () => { byId('history-sku').value = ''; location.hash = '#history'; byId('history-sku').focus(); });
  window.addEventListener('hashchange', () => { setStatus(''); route().then(focusHeading); });
  action(async () => { await Promise.all([loadInventory(), loadRecent()]); }).then(route);
}
function resetStageKeepFile() {
  Object.assign(state, {stage: 'file', proposal: null, previous: null, replaces: null, conflict: null, receipt: null, repeat: false, errors: []});
  renderImport();
}

/* ---------- Demo editor page ---------- */
function initDemo() {
  const render = rows => byId('inventory').replaceChildren(table([['SKU'], ['Count', true]],
    rows.map(row => h('tr', {}, skuCell(row.sku), h('td', {class: 'num', text: String(row.quantity)})))));
  const reload = async () => render(await request('/api/inventory'));
  byId('demo-form').addEventListener('submit', event => {
    event.preventDefault();
    action(async () => {
      await request('/api/demo-edit', JSON.stringify({sku: byId('sku').value, quantity: Number(byId('quantity').value)}));
      setStatus(`Saved ${byId('sku').value} = ${byId('quantity').value}. Return to the first tab and confirm the pending preview to see the conflict.`, 'success');
      await reload();
    });
  });
  byId('refresh').addEventListener('click', () => action(async () => { await reload(); setStatus('Live inventory reloaded.', 'info'); }));
  action(reload);
}

if (document.body.dataset.page === 'demo') initDemo();
else initApp();
