import concurrent.futures
import tempfile
import unittest
from pathlib import Path
from stock import Inventory, Conflict, Invalid


class InventoryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.store = Inventory(str(Path(self.directory.name) / 'test.sqlite3'))

    def preview(self):
        return self.store.preview(b'sku,quantity\nWIDGET,14\nNEW-SKU,3\nSTEADY,5')['preview_id']

    def quantities(self):
        return {r['sku']: r['quantity'] for r in self.store.inventory()}

    def test_apply_and_durable_retry(self):
        preview_id = self.preview()
        receipt = self.store.apply(preview_id)
        self.assertEqual(self.quantities(), {'WIDGET': 14, 'NEW-SKU': 3, 'STEADY': 5})
        self.assertEqual(receipt['unchanged_count'], 1)
        self.assertEqual([r['version_after'] for r in receipt['changes']], [2, 1])
        self.assertTrue(all(r['identity_after'] for r in receipt['changes']))
        self.assertEqual([(c['before'], c['after']) for c in receipt['changes']], [(10, 14), (None, 3)])
        reopened = Inventory(self.store.path)
        reopened.demo_edit('WIDGET', 8)
        self.assertEqual(reopened.apply(preview_id), receipt)
        self.assertEqual(self.quantities()['WIDGET'], 8)

    def test_stale_zero_writes_and_reconfirm(self):
        preview_id = self.preview()
        self.store.demo_edit('WIDGET', 9)
        with self.assertRaises(Conflict):
            self.store.apply(preview_id)
        self.assertEqual(self.quantities(), {'WIDGET': 9, 'STEADY': 5})
        fresh = self.preview()
        self.assertEqual(self.store.apply(fresh)['changes'][0]['before'], 9)

    def test_change_away_and_back(self):
        preview_id = self.preview()
        self.store.demo_edit('WIDGET', 9)
        self.store.demo_edit('WIDGET', 10)
        with self.assertRaises(Conflict):
            self.store.apply(preview_id)
        self.assertNotIn('NEW-SKU', self.quantities())

    def test_concurrent_new_sku_and_unchanged_edits(self):
        for sku, quantity in [('NEW-SKU', 7), ('STEADY', 5)]:
            with self.subTest(sku=sku):
                preview_id = self.preview()
                self.store.demo_edit(sku, quantity)
                before = self.store.inventory()
                with self.assertRaises(Conflict):
                    self.store.apply(preview_id)
                self.assertEqual(self.store.inventory(), before)

    def test_duplicate_confirm(self):
        preview_id = self.preview()
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            receipts = list(pool.map(self.store.apply, [preview_id, preview_id]))
        self.assertEqual(receipts[0], receipts[1])
        self.assertEqual(next(r for r in self.store.inventory() if r['sku'] == 'WIDGET')['version'], 2)

    def test_invalid_cannot_confirm(self):
        preview = self.store.preview(b'sku,quantity\nWIDGET,14\nWIDGET,9')
        self.assertIsNone(preview['preview_id'])
        with self.assertRaises(Invalid):
            self.store.apply('invented')
        self.assertEqual(self.quantities()['WIDGET'], 10)

    def test_failure_rolls_back_writes_and_receipt(self):
        preview_id = self.preview()
        with self.store.connection() as db:
            db.execute("CREATE TRIGGER fail_new BEFORE INSERT ON inventory BEGIN SELECT RAISE(ABORT, 'test'); END")
        import sqlite3
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.apply(preview_id)
        self.assertEqual(self.quantities()['WIDGET'], 10)
        with self.store.connection() as db:
            self.assertIsNone(db.execute('SELECT receipt FROM proposals WHERE id = ?', (preview_id,)).fetchone()[0])
            db.execute('DROP TRIGGER fail_new')
        self.assertEqual(self.store.apply(preview_id)['changes'][0]['after'], 14)

    def test_exact_case_create(self):
        proposal = self.store.preview(b'sku,quantity\nwidget,0\nWIDGET,14')
        self.assertFalse(proposal['errors'])
        self.store.apply(proposal['preview_id'])
        self.assertEqual(self.quantities()['widget'], 0)
        self.assertEqual(self.quantities()['WIDGET'], 14)

    def test_create_holds_lock_before_apply(self):
        import sqlite3
        import threading
        from unittest.mock import patch
        attempted = threading.Event()
        real_connect = sqlite3.connect
        def observed_connect(*args, **kwargs):
            connection = real_connect(*args, **kwargs)
            connection.set_trace_callback(lambda sql: attempted.set() if sql == 'BEGIN IMMEDIATE' else None)
            return connection
        preview_id = self.preview()
        with self.store.transaction() as db:
            db.execute("INSERT INTO inventory VALUES ('racing-create', 'NEW-SKU', 7, 1)")
            with patch('stock.sqlite3.connect', observed_connect):
                with concurrent.futures.ThreadPoolExecutor(1) as pool:
                    pending = pool.submit(self.store.apply, preview_id)
                    self.assertTrue(attempted.wait(2))
                    with self.assertRaises(concurrent.futures.TimeoutError):
                        pending.result(timeout=0.05)
                    db.commit()
                    with self.assertRaises(Conflict):
                        pending.result(timeout=3)
        self.assertEqual(self.quantities(), {'WIDGET': 10, 'STEADY': 5, 'NEW-SKU': 7})
