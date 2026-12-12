import json
import tempfile
import unittest
from pathlib import Path
from history import CompatibilityError, history_options
from stock import Inventory


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.store = Inventory(str(Path(self.directory.name) / 'history.sqlite3'))

    def applied(self, csv):
        return self.store.apply(self.store.preview(csv)['preview_id'])

    def test_exact_filter_includes_unchanged_and_survives_reopen(self):
        receipt = self.applied(b'sku,quantity\nWIDGET,10\nSTEADY,5')
        self.applied(b'sku,quantity\nwidget,7')
        reopened = Inventory(self.store.path)
        page = reopened.history(history_options({'sku': ['WIDGET']}))
        self.assertEqual([r['preview_id'] for r in page['receipts']], [receipt['preview_id']])
        self.assertEqual(page['receipts'][0]['unchanged_count'], 2)
        self.assertEqual(page['receipts'][0]['changes'], [])
        self.assertEqual(page['receipts'][0]['match'], {'sku': 'WIDGET', 'kind': 'unchanged', 'before': 10, 'after': 10})
        reopened.demo_edit('WIDGET', 99)
        self.assertEqual(reopened.receipt(receipt['preview_id']), receipt)
        self.assertIsNone(reopened.receipt('missing'))
        pending = reopened.preview(b'sku,quantity\nWIDGET,10')
        self.assertIsNone(reopened.receipt(pending['preview_id']))

    def test_summary_lists_changed_skus_and_filtered_row(self):
        self.applied(b'sku,quantity\nWIDGET,14\nNEW-SKU,3\nSTEADY,5')
        row = self.store.history(history_options({'sku': ['WIDGET']}))['receipts'][0]
        self.assertEqual(row['changes'], [{'sku': 'WIDGET', 'kind': 'changed', 'before': 10, 'after': 14},
                                          {'sku': 'NEW-SKU', 'kind': 'new', 'before': None, 'after': 3}])
        self.assertEqual(row['match'], {'sku': 'WIDGET', 'kind': 'changed', 'before': 10, 'after': 14})
        self.assertRegex(row['source_sha256'], '^[0-9a-f]{64}$')
        self.assertNotIn('match', self.store.history(history_options({}))['receipts'][0])

    def test_tie_order_keyset_and_filter_binding(self):
        receipts = [self.applied(f'sku,quantity\nA,{number}'.encode()) for number in range(4)]
        with self.store.connection() as db:
            for receipt in receipts:
                receipt['applied_at'] = '2026-12-12T10:00:00+00:00'
                db.execute('UPDATE proposals SET receipt=? WHERE id=?', (json.dumps(receipt), receipt['preview_id']))
        options = {'limit': ['2'], 'sku': ['A']}
        first = self.store.history(history_options(options))
        second = self.store.history(history_options(dict(options, cursor=[first['next_cursor']])))
        ids = [r['receipt_id'] for r in first['receipts'] + second['receipts']]
        self.assertEqual(ids, sorted([r['receipt_id'] for r in receipts], reverse=True))
        self.assertIsNone(second['next_cursor'])
        with self.assertRaises(ValueError):
            history_options({'cursor': [first['next_cursor']], 'sku': ['a']})

    def test_newer_receipt_does_not_duplicate_older_pages(self):
        for quantity in range(3):
            self.applied(f'sku,quantity\nA,{quantity}'.encode())
        first = self.store.history(history_options({'limit': ['1']}))
        newest = self.applied(b'sku,quantity\nA,4')
        second = self.store.history(history_options({'limit': ['50'], 'cursor': [first['next_cursor']]}))
        self.assertEqual(len(second['receipts']), 2)
        self.assertNotIn(newest['preview_id'], [r['preview_id'] for r in second['receipts']])

    def test_bad_options_and_explicit_compatibility(self):
        for query in [{'limit': ['0']}, {'limit': ['51']}, {'sku': ['']}, {'sku': ['A', 'B']}, {'x': ['1']}, {'cursor': ['bad']}]:
            with self.subTest(query=query), self.assertRaises(ValueError):
                history_options(query)
        receipt = self.applied(b'sku,quantity\nA,1')
        del receipt['applied_at']
        with self.store.connection() as db:
            db.execute('UPDATE proposals SET receipt=? WHERE id=?', (json.dumps(receipt), receipt['preview_id']))
        with self.assertRaises(CompatibilityError):
            self.store.history(history_options({}))
        self.assertEqual(self.store.receipt(receipt['preview_id']), receipt)
