import concurrent.futures
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from history import CompatibilityError
from proposals import migrate_refresh_lineage
from stock import Inventory, Conflict


class RefreshTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = str(Path(self.directory.name) / 'refresh.sqlite3')
        self.store = Inventory(self.path)
        self.parent = self.store.preview(b'sku,quantity\nWIDGET,14\nNEW-SKU,3\nSTEADY,5')['preview_id']

    def original(self):
        with self.store.connection() as db:
            return dict(db.execute('SELECT * FROM proposals WHERE id=?', (self.parent,)).fetchone())

    def test_all_conflicts_absence_and_version_only_zero_writes(self):
        self.store.demo_edit('WIDGET', 9)
        self.store.demo_edit('WIDGET', 10)
        self.store.demo_edit('NEW-SKU', 0)
        before = self.store.inventory()
        with self.assertRaises(Conflict) as caught:
            self.store.apply(self.parent)
        conflicts = caught.exception.conflicts
        self.assertEqual(len(conflicts), 2)
        self.assertEqual(conflicts[0]['reason'], 'version_changed')
        self.assertEqual(conflicts[0]['reviewed']['quantity'], conflicts[0]['live']['quantity'])
        self.assertNotEqual(conflicts[0]['reviewed']['version'], conflicts[0]['live']['version'])
        self.assertFalse(conflicts[1]['reviewed']['present'])
        self.assertIsNone(conflicts[1]['reviewed']['quantity'])
        self.assertEqual(conflicts[1]['live']['quantity'], 0)
        self.assertEqual(conflicts[1]['reason'], 'created')
        self.assertEqual(self.store.inventory(), before)
        self.assertIsNone(self.original()['receipt'])

    def test_immutable_refresh_and_repeat_after_apply(self):
        self.store.demo_edit('WIDGET', 9)
        original = self.original()
        child = self.store.refresh_proposal(self.parent)
        self.assertNotEqual(child['preview_id'], self.parent)
        self.assertEqual(child['changes'][0]['before'], 9)
        self.assertEqual(child['source_sha256'], json.loads(original['changes'])['source_sha256'])
        self.assertEqual(self.original(), original)
        self.assertEqual(self.store.refresh_proposal(self.parent), child)
        self.assertNotIn('NEW-SKU', [r['sku'] for r in self.store.inventory()])
        receipt = self.store.apply(child['preview_id'])
        self.assertEqual(self.store.refresh_proposal(self.parent), {'state': 'applied', 'receipt': receipt})
        self.assertEqual(self.store.refresh_proposal(child['preview_id']), {'state': 'applied', 'receipt': receipt})
        self.assertEqual(Inventory(self.path).apply(child['preview_id']), receipt)

    def test_current_and_applied_parent(self):
        with self.assertRaises(Conflict) as caught:
            self.store.refresh_proposal(self.parent)
        self.assertEqual(caught.exception.code, 'proposal_current')
        self.assertEqual(caught.exception.conflicts, [])
        receipt = self.store.apply(self.parent)
        self.assertEqual(self.store.refresh_proposal(self.parent), {'state': 'applied', 'receipt': receipt})
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM proposals').fetchone()[0], 1)

    def test_stale_successor_requires_next_generation(self):
        self.store.demo_edit('WIDGET', 9)
        child = self.store.refresh_proposal(self.parent)
        self.store.demo_edit('WIDGET', 8)
        with self.assertRaises(Conflict):
            self.store.apply(child['preview_id'])
        self.assertEqual(self.store.refresh_proposal(self.parent), child)
        grandchild = self.store.refresh_proposal(child['preview_id'])
        self.assertNotEqual(grandchild['preview_id'], child['preview_id'])
        self.assertEqual(grandchild['changes'][0]['before'], 8)
        self.assertEqual(self.store.refresh_proposal(self.parent), {'state': 'superseded', 'preview_id': child['preview_id'], 'successor_id': grandchild['preview_id']})
        self.assertEqual(self.store.apply(grandchild['preview_id'])['changes'][0]['before'], 8)

    def test_concurrent_refresh_and_duplicate_apply(self):
        self.store.demo_edit('WIDGET', 9)
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            children = list(pool.map(self.store.refresh_proposal, [self.parent, self.parent]))
            self.assertEqual(children[0], children[1])
            receipts = list(pool.map(self.store.apply, [children[0]['preview_id']] * 2))
        self.assertEqual(receipts[0], receipts[1])
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM proposals WHERE refreshed_from=?', (self.parent,)).fetchone()[0], 1)

    def test_unsupported_pending_shapes_preserve_records(self):
        stored = json.loads(self.original()['changes'])
        for unsupported in [stored['changes'], dict(stored, source_sha256=None), dict(stored, changes=[None]), dict(stored, changes=[dict(stored['changes'][0], after=True)])]:
            encoded = json.dumps(unsupported)
            with self.store.connection() as db:
                db.execute('UPDATE proposals SET changes=? WHERE id=?', (encoded, self.parent))
            for operation in [self.store.apply, self.store.refresh_proposal]:
                with self.assertRaises(CompatibilityError):
                    operation(self.parent)
            self.assertEqual(self.original()['changes'], encoded)
            self.assertIsNone(self.original()['receipt'])

    def test_superseded_parent_cannot_be_applied(self):
        self.store.demo_edit('WIDGET', 9)
        self.store.refresh_proposal(self.parent)
        with self.assertRaises(Conflict) as caught:
            self.store.apply(self.parent)
        self.assertEqual(caught.exception.code, 'proposal_superseded')
        self.assertIsNone(self.original()['receipt'])


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = str(Path(self.directory.name) / 'legacy.sqlite3')
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript('CREATE TABLE proposals (id TEXT PRIMARY KEY, changes TEXT NOT NULL, receipt TEXT);')

    def test_v1_receipt_and_bare_list_survive_migration(self):
        receipt = {'receipt_id': '00000000-0000-0000-0000-000000000001', 'preview_id': 'legacy',
                   'applied_at': '2026-12-12T12:00:00+00:00', 'changes': [], 'unchanged_count': 1}
        changes = json.dumps([{'sku': 'WIDGET', 'after': 10}])
        encoded = json.dumps(receipt)
        self.db.execute('INSERT INTO proposals VALUES (?,?,?)', ('legacy', changes, encoded))
        self.db.commit()
        store = Inventory(self.path)
        reopened = Inventory(self.path)
        self.assertEqual(reopened.apply('legacy'), receipt)
        self.assertEqual(reopened.receipt('legacy'), receipt)
        self.assertEqual(reopened.history(('WIDGET', 20, None))['receipts'][0]['preview_id'], 'legacy')
        row = self.db.execute('SELECT changes, receipt, refreshed_from FROM proposals').fetchone()
        self.assertEqual(row, (changes, encoded, None))
        self.assertEqual(self.db.execute('PRAGMA user_version').fetchone()[0], 1)

    def test_failed_migration_rolls_back_ddl_and_version(self):
        self.db.set_authorizer(lambda action, name, *args: sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_CREATE_INDEX else sqlite3.SQLITE_OK)
        self.db.execute('BEGIN IMMEDIATE')
        with self.assertRaises(sqlite3.DatabaseError):
            migrate_refresh_lineage(self.db)
        self.db.rollback()
        self.db.set_authorizer(lambda *args: sqlite3.SQLITE_OK)
        self.assertNotIn('refreshed_from', [row[1] for row in self.db.execute('PRAGMA table_info(proposals)')])
        self.assertEqual(self.db.execute('PRAGMA user_version').fetchone()[0], 0)
        self.db.execute('BEGIN IMMEDIATE')
        migrate_refresh_lineage(self.db)
        self.db.commit()
        self.assertEqual(self.db.execute('PRAGMA user_version').fetchone()[0], 1)

    def test_future_version_is_not_downgraded(self):
        self.db.execute('PRAGMA user_version=9')
        with self.assertRaises(CompatibilityError):
            migrate_refresh_lineage(self.db)
        self.assertEqual(self.db.execute('PRAGMA user_version').fetchone()[0], 9)

    def test_future_startup_preserves_entire_database(self):
        self.db.execute("INSERT INTO proposals VALUES ('kept', '[]', NULL)")
        self.db.execute('PRAGMA user_version=9')
        self.db.commit()
        before_schema = self.db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY name').fetchall()
        with self.assertRaises(CompatibilityError):
            Inventory(self.path)
        self.assertEqual(self.db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY name').fetchall(), before_schema)
        self.assertEqual(self.db.execute('SELECT * FROM proposals').fetchall(), [('kept', '[]', None)])
        self.assertEqual(self.db.execute('PRAGMA user_version').fetchone()[0], 9)

    def test_startup_migration_failure_leaves_no_initialization_writes(self):
        from unittest.mock import patch
        import stock
        real_migration = stock.migrate_refresh_lineage
        def fail_after_migration(db):
            real_migration(db)
            raise sqlite3.DatabaseError('synthetic migration failure')
        before_schema = self.db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY name').fetchall()
        with patch('stock.migrate_refresh_lineage', fail_after_migration), self.assertRaises(sqlite3.DatabaseError):
            Inventory(self.path)
        self.assertEqual(self.db.execute('SELECT type,name,sql FROM sqlite_master ORDER BY name').fetchall(), before_schema)
        self.assertEqual(self.db.execute('PRAGMA user_version').fetchone()[0], 0)

    def test_inconsistent_schema_markers_fail_explicitly(self):
        for version in [-1, 1]:
            with self.subTest(version=version):
                self.db.execute(f'PRAGMA user_version={version}')
                with self.assertRaises(CompatibilityError):
                    Inventory(self.path)
        self.db.execute('PRAGMA user_version=0')
        self.db.execute('ALTER TABLE proposals ADD COLUMN refreshed_from TEXT')
        self.db.commit()
        with self.assertRaises(CompatibilityError):
            Inventory(self.path)
