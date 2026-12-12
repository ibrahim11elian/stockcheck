import hashlib
from datetime import datetime, timezone
import json
import sqlite3
import uuid
from contextlib import contextmanager
from proposals import validated_proposal, migrate_refresh_lineage, schema_version
from history import receipt_page, stored_receipt
from csv_preview import parse_csv, preview_rows, blank_line_count


class Conflict(Exception):
    def __init__(self, message, conflicts=None, code='stale_proposal'):
        super().__init__(message)
        self.conflicts = conflicts or []
        self.code = code


class Invalid(Exception):
    pass


class Inventory:
    def __init__(self, path):
        self.path = path
        with self.transaction() as db:
            schema_version(db)
            db.execute('CREATE TABLE IF NOT EXISTS inventory ('
                       'id TEXT PRIMARY KEY, sku TEXT UNIQUE COLLATE BINARY NOT NULL, '
                       'quantity INTEGER NOT NULL CHECK(quantity >= 0), version INTEGER NOT NULL)')
            db.execute('CREATE TABLE IF NOT EXISTS proposals ('
                       'id TEXT PRIMARY KEY, changes TEXT NOT NULL, receipt TEXT)')
            migrate_refresh_lineage(db)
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
                db.execute('INSERT INTO proposals (id, changes, receipt) VALUES (?, ?, NULL)', (preview_id, json.dumps({'changes': changes, 'source_sha256': hashlib.sha256(content).hexdigest()})))
        return {'preview_id': preview_id, 'changes': changes, 'errors': errors, 'blank_lines': blank_line_count(content) if not errors else None}

    def apply(self, preview_id):
        with self.transaction() as db:
            proposal = db.execute('SELECT * FROM proposals WHERE id = ?', (preview_id,)).fetchone()
            if proposal is None:
                raise Invalid('Unknown preview. Upload and inspect a fresh preview.')
            if proposal['receipt'] is not None:
                return json.loads(proposal['receipt'])
            if db.execute('SELECT id FROM proposals WHERE refreshed_from = ?', (preview_id,)).fetchone():
                raise Conflict('Proposal was superseded. Load its saved successor and review it.', code='proposal_superseded')
            stored = validated_proposal(proposal['changes'])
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
        conflicts = self.conflicts(db, changes)
        if conflicts:
            raise Conflict('Inventory changed. Nothing applied. Review the conflicts and refresh the proposal.', conflicts)

    def conflicts(self, db, changes):
        conflicts = []
        for change in changes:
            live = db.execute('SELECT id, quantity, version FROM inventory WHERE sku = ?', (change['sku'],)).fetchone()
            reason = self.conflict_reason(change, live)
            if reason:
                conflicts.append({'sku': change['sku'], 'reason': reason, 'requested': change['after'],
                                  'reviewed': {'present': change['identity'] is not None, 'quantity': change['before'],
                                               'identity': change['identity'], 'version': change['version']},
                                  'live': {'present': live is not None, 'quantity': live['quantity'] if live else None,
                                           'identity': live['id'] if live else None, 'version': live['version'] if live else None}})
        return conflicts

    @staticmethod
    def conflict_reason(change, live):
        if change['identity'] is None:
            return 'created' if live is not None else None
        if live is None:
            return 'missing'
        if live['id'] != change['identity']:
            return 'replaced'
        return 'version_changed' if live['version'] != change['version'] else None

    def refresh_proposal(self, preview_id):
        with self.transaction() as db:
            parent = db.execute('SELECT * FROM proposals WHERE id = ?', (preview_id,)).fetchone()
            if parent is None:
                raise Invalid('Unknown preview. Re-upload the CSV.')
            child = db.execute('SELECT * FROM proposals WHERE refreshed_from = ?', (preview_id,)).fetchone()
            if child is not None:
                descendant = db.execute('SELECT id FROM proposals WHERE refreshed_from = ?', (child['id'],)).fetchone()
                if child['receipt'] is None and descendant is not None:
                    return {'state': 'superseded', 'preview_id': child['id'], 'successor_id': descendant['id']}
                return self.proposal_response(child)
            if parent['receipt'] is not None:
                return {'state': 'applied', 'receipt': json.loads(parent['receipt'])}
            stored = validated_proposal(parent['changes'])
            if not self.conflicts(db, stored['changes']):
                raise Conflict('Proposal is still current. Review and confirm it.', code='proposal_current')
            return self.create_successor(db, preview_id, stored)

    def create_successor(self, db, parent_id, stored):
        current = {row['sku']: dict(row) for row in db.execute('SELECT * FROM inventory')}
        rows = [{'sku': row['sku'], 'quantity': row['after'], 'errors': []} for row in stored['changes']]
        successor = {'source_sha256': stored['source_sha256'], 'changes': preview_rows(rows, current)}
        identity = str(uuid.uuid4())
        db.execute('INSERT INTO proposals (id, changes, refreshed_from) VALUES (?, ?, ?)',
                   (identity, json.dumps(successor), parent_id))
        return {'state': 'pending', 'preview_id': identity, 'changes': successor['changes'],
                'source_sha256': stored['source_sha256'], 'refreshed_from': parent_id}

    @staticmethod
    def proposal_response(proposal):
        if proposal['receipt'] is not None:
            return {'state': 'applied', 'receipt': json.loads(proposal['receipt'])}
        stored = validated_proposal(proposal['changes'])
        return {'state': 'pending', 'preview_id': proposal['id'], 'changes': stored['changes'],
                'source_sha256': stored['source_sha256'], 'refreshed_from': proposal['refreshed_from']}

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
