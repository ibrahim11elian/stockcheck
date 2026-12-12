import base64
import binascii
import json
import uuid
from datetime import datetime, timezone

from csv_preview import validate_row


class CompatibilityError(Exception):
    pass


def proposal_changes(encoded):
    try:
        stored = json.loads(encoded)
        changes = stored['changes'] if isinstance(stored, dict) else stored
        if not isinstance(changes, list) or not changes:
            raise ValueError('Missing proposal rows')
        if any(not isinstance(row, dict) or not isinstance(row.get('sku'), str) for row in changes):
            raise ValueError('Invalid proposal rows')
        return changes
    except (ValueError, KeyError, TypeError) as error:
        raise CompatibilityError('Unsupported stored proposal. Original records were preserved; re-upload the CSV.') from error


def stored_receipt(encoded):
    try:
        receipt = json.loads(encoded)
        if not isinstance(receipt, dict) or not isinstance(receipt.get('changes'), list):
            raise ValueError('Invalid receipt')
        if any(not isinstance(receipt.get(field), str) or not receipt[field] for field in ('preview_id', 'receipt_id')):
            raise ValueError('Missing receipt identity')
        if type(receipt.get('unchanged_count')) is not int or receipt['unchanged_count'] < 0:
            raise ValueError('Missing unchanged count')
        for change in receipt['changes']:
            if not isinstance(change, dict) or not isinstance(change.get('sku'), str) or not change['sku']:
                raise ValueError('Invalid receipt change')
            if change.get('kind') not in ('new', 'changed') or 'before' not in change:
                raise ValueError('Invalid receipt change kind')
            if change['before'] is not None and type(change['before']) is not int:
                raise ValueError('Invalid before quantity')
            if type(change.get('after')) is not int:
                raise ValueError('Invalid after quantity')
        return receipt
    except (ValueError, TypeError) as error:
        raise CompatibilityError('Unsupported stored receipt; original record was preserved.') from error


def receipt_key(receipt):
    try:
        applied = datetime.fromisoformat(receipt['applied_at'])
        if applied.tzinfo is None:
            raise ValueError('Missing timezone')
        identity = str(uuid.UUID(receipt['receipt_id']))
        return applied.astimezone(timezone.utc).isoformat(timespec='microseconds'), identity
    except (KeyError, TypeError, ValueError, AttributeError) as error:
        raise CompatibilityError('History requires a valid receipt timestamp and ID; original records were preserved.') from error


def history_options(query):
    if set(query) - {'sku', 'limit', 'cursor'} or any(len(parts) != 1 for parts in query.values()):
        raise ValueError('Unknown or repeated history parameter.')
    sku = query.get('sku', [None])[0]
    if sku is not None and validate_row(0, [sku, '0'])['errors']:
        raise ValueError('Filter must be an exact valid SKU.')
    limit = query.get('limit', ['20'])[0]
    if not limit.isascii() or not limit.isdigit() or not 1 <= int(limit) <= 50:
        raise ValueError('History limit must be 1–50.')
    return sku, int(limit), decode_cursor(query.get('cursor', [None])[0], sku)


def decode_cursor(encoded, sku):
    if encoded is None:
        return None
    try:
        if not encoded or len(encoded) > 1024:
            raise ValueError('Cursor length')
        cursor = json.loads(base64.b64decode(encoded, altchars=b'-_', validate=True))
        if set(cursor) != {'v', 'sku', 'key'} or type(cursor['v']) is not int or cursor['v'] != 1 or cursor['sku'] != sku:
            raise ValueError('Cursor binding')
        key = cursor['key']
        if not isinstance(key, list) or len(key) != 2 or not all(isinstance(part, str) for part in key):
            raise ValueError('Cursor key')
        if tuple(key) != receipt_key({'applied_at': key[0], 'receipt_id': key[1]}):
            raise ValueError('Cursor format')
        return tuple(key)
    except (ValueError, TypeError, KeyError, binascii.Error, CompatibilityError) as error:
        raise ValueError('Invalid history cursor or filter mismatch.') from error


def encode_cursor(key, sku):
    return base64.urlsafe_b64encode(json.dumps({'v': 1, 'sku': sku, 'key': key}).encode()).decode()


def receipt_page(proposals, options):
    sku, limit, before = options
    matches = []
    for proposal in proposals:
        receipt = stored_receipt(proposal['receipt'])
        key = receipt_key(receipt)
        changes = proposal_changes(proposal['changes'])
        match = next((row for row in changes if row['sku'] == sku), None) if sku is not None else None
        if (sku is None or match is not None) and (before is None or key < before):
            matches.append((key, proposal['id'], receipt, match))
    matches.sort(key=lambda entry: entry[0], reverse=True)
    page = matches[:limit]
    summaries = [summary(identity, receipt, match) for _, identity, receipt, match in page]
    return {'receipts': summaries, 'next_cursor': encode_cursor(page[-1][0], sku) if len(matches) > limit else None}


def summary(identity, receipt, match):
    """One history row: counts, the changed SKUs and, when filtered, the matched SKU's stored row."""
    row = {'preview_id': identity, 'receipt_id': receipt['receipt_id'], 'applied_at': receipt['applied_at'],
           'source_sha256': receipt.get('source_sha256'),
           'changed_count': sum(change['kind'] == 'changed' for change in receipt['changes']),
           'new_count': sum(change['kind'] == 'new' for change in receipt['changes']),
           'unchanged_count': receipt['unchanged_count'],
           'changes': [{field: change[field] for field in ('sku', 'kind', 'before', 'after')} for change in receipt['changes']]}
    if match is not None:
        row['match'] = {'sku': match['sku'], 'kind': match.get('kind'), 'before': match.get('before'), 'after': match.get('after')}
    return row
