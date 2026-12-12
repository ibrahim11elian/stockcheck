import csv
import io
import re
import unicodedata
from collections import Counter

MAX_BYTES = 64 * 1024
MAX_ROWS = 500
MAX_QUANTITY = 1_000_000


def parse_csv(content):
    if len(content) > MAX_BYTES:
        return [], ['File exceeds 64 KiB.']
    try:
        text = content.decode('utf-8-sig')
    except UnicodeDecodeError:
        return [], ['File must be UTF-8.']
    rows, errors = [], []
    try:
        reader = csv.reader(io.StringIO(text, newline=''), strict=True)
        if next(reader, None) != ['sku', 'quantity']:
            return [], ['Header must be exactly sku,quantity.']
        next_line = reader.line_num + 1
        for cells in reader:
            row_number = next_line
            next_line = reader.line_num + 1
            if not cells:
                continue
            if len(rows) >= MAX_ROWS:
                return [], ['Maximum 500 inventory rows.']
            rows.append(validate_row(row_number, cells))
    except csv.Error as error:
        return [], [f'CSV syntax error: {error}']
    counts = Counter(row['sku'] for row in rows if row['sku'] is not None)
    for row in rows:
        if row['sku'] is not None and counts[row['sku']] > 1:
            row['errors'].append('Duplicate SKU; every occurrence is blocked.')
        errors.extend(f"Row {row['row']}: {error}" for error in row['errors'])
    if not rows:
        errors.append('At least one inventory row is required.')
    return rows, errors


def blank_line_count(content):
    reader = csv.reader(io.StringIO(content.decode('utf-8-sig'), newline=''), strict=True)
    return sum(not cells for cells in reader)


def validate_row(row_number, cells):
    row = {'row': row_number, 'sku': cells[0] if cells else None, 'quantity': None, 'errors': []}
    if len(cells) != 2:
        row['errors'].append('Expected exactly two fields (sku,quantity).')
        return row
    sku, quantity = cells
    row['sku'] = sku
    if not sku or len(sku) > 64 or sku != sku.strip() or any(unicodedata.category(c) in {'Cc', 'Cf', 'Zl', 'Zp'} for c in sku):
        row['errors'].append('SKU must be 1–64 characters without edge whitespace or control characters.')
    if not re.fullmatch(r'[0-9]{1,7}', quantity) or int(quantity) > MAX_QUANTITY:
        row['errors'].append('Quantity must be an integer from 0 to 1000000.')
    else:
        row['quantity'] = int(quantity)
    return row


def preview_rows(rows, inventory):
    if not rows or any(row["errors"] for row in rows):
        return []
    changes = []
    for row in rows:
        existing = inventory.get(row['sku'])
        before = existing['quantity'] if existing is not None else None
        changes.append({
            'sku': row['sku'], 'before': before, 'after': row['quantity'],
            'kind': 'new' if existing is None else ('unchanged' if before == row['quantity'] else 'changed'),
            'identity': existing['id'] if existing is not None else None,
            'version': existing['version'] if existing is not None else None,
        })
    return changes
