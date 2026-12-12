'use strict';
const byId = id => document.getElementById(id);
let previewId = null;
let receiptPreviewId = null;
let recoveryPreviewId = null;
let busy = false;
let historyCursor = null;
let historySku = '';
let historyRows = [];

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
    error.details = payload;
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
    if (document.activeElement !== document.body && !controls.includes(document.activeElement)) return;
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
  recoveryPreviewId = null;
  byId('conflict').hidden = true;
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
    byId('conflict').hidden = true;
    recoveryPreviewId = null;
    showReceipt(receipt);
    status('Batch confirmed. Receipt saved with the inventory update.', 'success');
    await refresh();
    await loadHistory();
  } catch (error) {
    if (error.conflict && ['stale_proposal', 'proposal_superseded'].includes(error.details.code)) {
      recoveryPreviewId = id;
      previewId = null;
      byId('review').hidden = true;
      byId('receipt').hidden = true;
      showConflicts(error.details.conflicts, error.details.code);
      await refresh();
    }
    throw error;
  }
}
byId('refresh').addEventListener('click', () => action(refresh));
if (byId('preview')) {
  byId('file').addEventListener('change', () => { clearPreview(); recoveryPreviewId = null; byId('conflict').hidden = true; byId('receipt').hidden = true; status('File selected. Inspect it before confirming.'); });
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
action(async () => { await refresh(); if (byId('history-list')) await loadHistory(); });

function showReceipt(receipt) {
  receiptPreviewId = receipt.preview_id;
  byId('receipt-id').textContent = `Receipt ${receipt.receipt_id} · Applied ${receipt.applied_at || 'Unavailable'} · Source SHA-256 ${receipt.source_sha256 || 'Unavailable'} · Preview ${receipt.preview_id}`;
  diff(byId('receipt-changes'), receipt.changes);
  byId('unchanged').textContent = `${receipt.unchanged_count} unchanged SKU(s).`;
  byId('receipt').hidden = false;
}
async function loadHistory(cursor = null, sku = historySku) {
  const query = new URLSearchParams();
  if (sku) query.set('sku', sku);
  if (cursor) query.set('cursor', cursor);
  const page = await request(`/api/receipts?${query}`);
  historySku = sku;
  historyRows = cursor ? historyRows.concat(page.receipts) : page.receipts;
  historyCursor = page.next_cursor;
  const list = byId('history-list');
  list.replaceChildren();
  const filterLabel = document.createElement('p');
  filterLabel.textContent = historySku ? `Showing exact SKU: ${historySku}` : 'Showing all successful imports.';
  list.append(filterLabel);
  if (!historyRows.length) list.append(document.createTextNode('No successful imports match this filter.'));
  historyRows.forEach(receipt => {
    const entry = document.createElement('p');
    const button = document.createElement('button');
    button.className = 'secondary';
    button.textContent = `View receipt ${receipt.receipt_id}`;
    button.addEventListener('click', () => action(async () => {
      showReceipt(await request(`/api/receipts/${encodeURIComponent(receipt.preview_id)}`));
      byId('receipt-title').tabIndex = -1;
      byId('receipt-title').focus();
      status('Saved receipt loaded. It records the original applied changes.');
    }));
    entry.textContent = `${receipt.applied_at} · ${receipt.changed_count} changed, ${receipt.new_count} new, ${receipt.unchanged_count} unchanged `;
    entry.append(button); list.append(entry);
  });
  byId('history-next').hidden = !historyCursor;
}
if (byId('history-form')) {
  byId('history-form').addEventListener('submit', event => {
    event.preventDefault();
    action(async () => { await loadHistory(null, byId('history-sku').value); status('History filter applied.'); });
  });
  byId('history-refresh').addEventListener('click', () => action(async () => { await loadHistory(); status('History reloaded.'); }));
  byId('history-next').addEventListener('click', () => action(() => loadHistory(historyCursor)));
}

function showConflicts(conflicts, code) {
  byId('conflict-title').textContent = code === 'proposal_superseded' ? 'Proposal already refreshed' : 'Inventory changed since review';
  byId('conflict-help').textContent = code === 'proposal_superseded'
    ? 'Nothing applied. Load the saved successor, inspect its snapshot and confirm explicitly.'
    : 'Nothing applied. Live values below were observed when confirmation failed. Refresh from the saved stock count, review the new diff, then confirm again.';
  const descriptions = {created: 'SKU created since review', missing: 'Reviewed row is missing', replaced: 'Row identity changed', version_changed: 'Edited since review'};
  table(byId('conflicts'), ['SKU', 'Reason', 'Reviewed', 'Live at rejection', 'Requested'], conflicts.map(conflict => {
    const unchangedQuantity = conflict.reason === 'version_changed' && conflict.reviewed.quantity === conflict.live.quantity;
    const reason = unchangedQuantity ? 'Edited since review; quantity currently matches reviewed value' : descriptions[conflict.reason];
    return [conflict.sku, reason, conflict.reviewed.present ? conflict.reviewed.quantity : 'Absent',
      conflict.live.present ? conflict.live.quantity : 'Absent', conflict.requested];
  }));
  if (!conflicts.length) byId('conflicts').replaceChildren();
  byId('conflict').hidden = false;
}
async function refreshProposal() {
  const proposal = await request(`/api/previews/${encodeURIComponent(recoveryPreviewId)}/refresh`, '{}');
  byId('conflict').hidden = true;
  if (proposal.state === 'superseded') {
    clearPreview();
    recoveryPreviewId = proposal.preview_id;
    showConflicts([], 'proposal_superseded');
    status('The saved successor was refreshed again. Load its successor; nothing has been applied by this request.');
    return;
  }
  if (proposal.state === 'applied') {
    clearPreview(); recoveryPreviewId = null; showReceipt(proposal.receipt);
    status('This proposal was already applied. Its saved receipt is shown.');
    await refresh(); await loadHistory();
    return;
  }
  previewId = proposal.preview_id;
  recoveryPreviewId = null;
  diff(byId('diff'), proposal.changes);
  byId('review').hidden = false;
  status('Saved successor loaded. Inspect this snapshot and explicitly confirm again. If inventory changed again, confirmation will reject it safely.');
  byId('review-title').tabIndex = -1;
  byId('review-title').focus();
}
if (byId('proposal-refresh')) byId('proposal-refresh').addEventListener('click', () => action(refreshProposal));
