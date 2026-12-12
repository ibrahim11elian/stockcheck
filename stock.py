import hashlib
from datetime import datetime, timezone
import json
import sqlite3
import uuid
from contextlib import contextmanager
from history import receipt_page, stored_receipt
from csv_preview import parse_csv, preview_rows, blank_line_count


class Conflict(Exception):
    pass


class Invalid(Exception):
    pass


class Inventory:
    def __init__(self, path):
        self.path = path
        with self.connection() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS inventory (
                    id TEXT PRIMARY KEY, sku TEXT UNIQUE COLLATE BINARY NOT NULL,
                    quantity INTEGER NOT NULL CHECK(quantity >= 0), version INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS proposals (
                    id TEXT PRIMARY KEY, changes TEXT NOT NULL, receipt TEXT);
            ''')
            db.executemany('INSERT OR IGNORE INTO inventory VALUES (?, ?, ?, 1)',
                           [('seed-widget', 'WIDGET', 10), ('seed-steady', 'STEADY', 5)])

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            yield db
        finally:
            db.close()

    @contextmanager
    def transaction(self):
        with self.connection() as db:
            db.execute('BEGIN IMMEDIATE')
            try:
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise

    def inventory(self):
        with self.connection() as db:
            return [dict(row) for row in db.execute('SELECT * FROM inventory ORDER BY sku')]

    def history(self, options):
        with self.connection() as db:
            proposals = db.execute('SELECT id, changes, receipt FROM proposals WHERE receipt IS NOT NULL').fetchall()
        return receipt_page(proposals, options)

    def receipt(self, preview_id):
        with self.connection() as db:
            proposal = db.execute('SELECT receipt FROM proposals WHERE id = ?', (preview_id,)).fetchone()
        return stored_receipt(proposal['receipt']) if proposal and proposal['receipt'] is not None else None

    def preview(self, content):
        rows, errors = parse_csv(content)
        with self.transaction() as db:
            current = {row['sku']: dict(row) for row in db.execute('SELECT * FROM inventory')}
            changes = preview_rows(rows, current)
            preview_id = None
            if not errors:
                preview_id = str(uuid.uuid4())
                db.execute('INSERT INTO proposals VALUES (?, ?, NULL)', (preview_id, json.dumps({'changes': changes, 'source_sha256': hashlib.sha256(content).hexdigest()})))
        return {'preview_id': preview_id, 'changes': changes, 'errors': errors, 'blank_lines': blank_line_count(content) if not errors else None}

    def apply(self, preview_id):
        with self.transaction() as db:
            proposal = db.execute('SELECT * FROM proposals WHERE id = ?', (preview_id,)).fetchone()
            if proposal is None:
                raise Invalid('Unknown preview. Upload and inspect a fresh preview.')
            if proposal['receipt'] is not None:
                return json.loads(proposal['receipt'])
            stored = json.loads(proposal['changes'])
            changes = stored['changes']
            self.check_versions(db, changes)
            for change in changes:
                self.write_change(db, change)
            receipt = {'applied_at': datetime.now(timezone.utc).isoformat(),
                       'source_sha256': stored['source_sha256'], 'receipt_id': str(uuid.uuid4()), 'preview_id': preview_id,
                       'changes': self.receipt_changes(db, changes),
                       'unchanged_count': sum(c['kind'] == 'unchanged' for c in changes)}
            db.execute('UPDATE proposals SET receipt = ? WHERE id = ?', (json.dumps(receipt), preview_id))
            return receipt

    def receipt_changes(self, db, changes):
        applied = []
        for change in changes:
            if change['kind'] == 'unchanged':
                continue
            current = db.execute('SELECT id, version FROM inventory WHERE sku = ?', (change['sku'],)).fetchone()
            applied.append(dict(change, identity_after=current['id'], version_after=current['version']))
        return applied

    def check_versions(self, db, changes):
        for change in changes:
            current = db.execute('SELECT id, version FROM inventory WHERE sku = ?', (change['sku'],)).fetchone()
            if change['identity'] is None:
                stale = current is not None
            else:
                stale = current is None or (current['id'], current['version']) != (change['identity'], change['version'])
            if stale:
                raise Conflict('Inventory changed. Nothing applied. Upload again, inspect the fresh preview and confirm again.')

    def write_change(self, db, change):
        if change['kind'] == 'new':
            db.execute('INSERT INTO inventory VALUES (?, ?, ?, 1)', (str(uuid.uuid4()), change['sku'], change['after']))
        elif change['kind'] == 'changed':
            db.execute('UPDATE inventory SET quantity = ?, version = version + 1 WHERE id = ?', (change['after'], change['identity']))

    def demo_edit(self, sku, quantity):
        try:
            content = ('sku,quantity\n' + self.csv_row(sku, quantity)).encode()
        except UnicodeEncodeError as error:
            raise Invalid('SKU must be valid UTF-8 text.') from error
        rows, errors = parse_csv(content)
        if errors:
            raise Invalid('Invalid demo SKU or quantity.')
        with self.transaction() as db:
            existing = db.execute('SELECT id FROM inventory WHERE sku = ?', (rows[0]['sku'],)).fetchone()
            if existing:
                db.execute('UPDATE inventory SET quantity = ?, version = version + 1 WHERE id = ?', (rows[0]['quantity'], existing['id']))
            else:
                db.execute('INSERT INTO inventory VALUES (?, ?, ?, 1)', (str(uuid.uuid4()), rows[0]['sku'], rows[0]['quantity']))

    @staticmethod
    def csv_row(sku, quantity):
        import csv
        import io
        stream = io.StringIO(newline='')
        csv.writer(stream).writerow([sku, quantity])
        return stream.getvalue()
