'use strict';
const byId = id => document.getElementById(id);
let previewId = null;
let receiptPreviewId = null;
let busy = false;

function status(message, kind = '') {
  byId('status').textContent = message;
  byId('status').className = kind;
  byId('status').style.whiteSpace = 'pre-line';
}
async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {method: 'POST', body});
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.error || 'Request failed.');
    error.conflict = response.status === 409;
    throw error;
  }
  return payload;
}
function table(container, headings, rows) {
  const element = document.createElement('table');
  const head = element.createTHead().insertRow();
  headings.forEach(heading => {
    const cell = document.createElement('th');
    cell.scope = 'col'; cell.textContent = heading; head.append(cell);
  });
  const body = element.createTBody();
  rows.forEach(row => {
    const tr = body.insertRow();
    row.forEach(text => { tr.insertCell().textContent = text; });
  });
  container.replaceChildren(element);
}
function diff(container, changes) {
  table(container, ['SKU', 'Status', 'Before', 'After'], changes.map(change =>
    [change.sku, change.kind, change.before === null ? 'Absent' : change.before, change.after]));
}
async function refresh() {
  const inventory = await request('/api/inventory');
  table(byId('inventory'), ['SKU', 'Quantity'], inventory.map(row => [row.sku, row.quantity]));
}
async function action(operation) {
  if (busy) return;
  busy = true;
  const initiatingControl = document.activeElement;
  const controls = [...document.querySelectorAll('button, input')];
  controls.forEach(control => { control.disabled = true; });
  try { await operation(); }
  catch (error) { status(error.message, 'error'); }
  finally {
    busy = false;
    controls.forEach(control => { control.disabled = false; });
    if (byId('confirm')) byId('confirm').disabled = !previewId;
    if (initiatingControl !== document.body && initiatingControl.isConnected &&
        !initiatingControl.disabled && initiatingControl.getClientRects().length) {
      initiatingControl.focus();
    } else if (initiatingControl !== document.body) {
      byId('status').tabIndex = -1;
      byId('status').focus();
    }
  }
}
function clearPreview() {
  previewId = null;
  byId('confirm').disabled = true;
  byId('review').hidden = true;
}
async function inspect() {
  clearPreview();
  byId('receipt').hidden = true;
  const file = byId('file').files[0];
  if (!file) throw new Error('Choose a CSV file first.');
  if (file.size > 65536) throw new Error('File exceeds 64 KiB.');
  status('Checking CSV…');
  const proposal = await request('/api/preview', await file.arrayBuffer());
  diff(byId('diff'), proposal.changes);
  byId('review').hidden = false;
  if (proposal.errors.length) {
    byId('review').hidden = true;
    status(proposal.errors.join('\n'), 'error');
    byId('status').style.whiteSpace = 'pre-line';
    return;
  }
  previewId = proposal.preview_id;
  status(`Preview ready. ${proposal.blank_lines} blank line(s) ignored. Review the exact before and after counts.`);
}
async function confirm(id) {
  try {
    const receipt = await request('/api/apply', JSON.stringify({preview_id: id}));
    clearPreview();
    receiptPreviewId = receipt.preview_id;
    byId('receipt-id').textContent = `Receipt ${receipt.receipt_id} · Applied ${receipt.applied_at} · Source SHA-256 ${receipt.source_sha256} · Preview ${receipt.preview_id}`;
    diff(byId('receipt-changes'), receipt.changes);
    byId('unchanged').textContent = `${receipt.unchanged_count} unchanged SKU(s).`;
    byId('receipt').hidden = false;
    status('Batch confirmed. Receipt saved with the inventory update.', 'success');
    await refresh();
  } catch (error) {
    if (error.conflict) { clearPreview(); await refresh(); }
    throw error;
  }
}
byId('refresh').addEventListener('click', () => action(refresh));
if (byId('preview')) {
  byId('file').addEventListener('change', () => { clearPreview(); byId('receipt').hidden = true; status('File selected. Inspect it before confirming.'); });
  byId('preview').addEventListener('click', () => action(inspect));
  byId('confirm').addEventListener('click', () => action(() => confirm(previewId)));
  byId('retry').addEventListener('click', () => action(() => confirm(receiptPreviewId)));
}
if (byId('demo-form')) byId('demo-form').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    await request('/api/demo-edit', JSON.stringify({sku: byId('sku').value, quantity: Number(byId('quantity').value)}));
    status('Demo edit saved. Return to the first tab and try confirming the pending preview.', 'success');
    await refresh();
  });
});
action(refresh);
