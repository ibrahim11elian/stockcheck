import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from server import make_server


class HttpTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.server = make_server(str(Path(directory.name) / 'http.sqlite3'), 0)
        worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f'http://127.0.0.1:{self.server.server_port}'

    def post(self, path, payload):
        encoded = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        request = urllib.request.Request(self.url + path, data=encoded, method='POST')
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as response:
            return response.code, json.load(response)

    def test_actual_http_demo_and_payload_binding(self):
        with urllib.request.urlopen(self.url) as response:
            self.assertIn(b'<h1 id="import-title" tabindex="-1">Import a stock count</h1>', response.read())
        content = b'sku,quantity\nWIDGET,14\nNEW-SKU,3\nSTEADY,5\n'
        _, preview = self.post('/api/preview', content)
        self.assertEqual(preview['changes'][0]['before'], 10)
        status, _ = self.post('/api/apply', {'preview_id': preview['preview_id'], 'changes': []})
        self.assertEqual(status, 400)
        self.assertEqual(self.post('/api/demo-edit', {'sku': 'WIDGET', 'quantity': 9})[0], 200)
        status, conflict = self.post('/api/apply', {'preview_id': preview['preview_id']})
        self.assertEqual(status, 409)
        self.assertNotIn('receipt_id', conflict)
        self.assertEqual({r['sku']: r['quantity'] for r in self.server.inventory.inventory()}, {'WIDGET': 9, 'STEADY': 5})
        _, fresh = self.post('/api/preview', content)
        self.assertEqual(fresh['changes'][0]['before'], 9)
        _, receipt = self.post('/api/apply', {'preview_id': fresh['preview_id']})
        self.assertEqual(self.post('/api/apply', {'preview_id': fresh['preview_id']})[1], receipt)
        self.assertEqual(len(receipt['source_sha256']), 64)
        self.assertTrue(receipt['applied_at'])

    def test_invalid_and_bounded_requests(self):
        _, invalid = self.post('/api/preview', b'sku,quantity\nA,1\nA,2')
        self.assertIsNone(invalid['preview_id'])
        self.assertEqual(self.post('/api/preview', b'x' * 65537)[0], 400)
        self.assertEqual(self.post('/api/demo-edit', {'sku': 'A', 'quantity': True})[0], 400)
        self.assertEqual(self.post('/api/apply', [1])[0], 400)

    def test_database_unavailable_preserves_retry(self):
        import sqlite3
        from unittest.mock import patch
        _, preview = self.post('/api/preview', b'sku,quantity\nWIDGET,14')
        with patch.object(self.server.inventory, 'apply', side_effect=sqlite3.OperationalError('database is locked')):
            status, failure = self.post('/api/apply', {'preview_id': preview['preview_id']})
        self.assertEqual(status, 503)
        self.assertNotIn('receipt_id', failure)
        self.assertEqual(self.server.inventory.inventory()[-1]['quantity'], 10)
        status, receipt = self.post('/api/apply', {'preview_id': preview['preview_id']})
        self.assertEqual(status, 200)
        self.assertEqual(receipt['changes'][0]['after'], 14)

    def test_local_origin_and_database_error_responses(self):
        from unittest.mock import patch
        import sqlite3
        for method, headers in [('GET', {'Host': 'example.invalid'}), ('POST', {'Origin': 'http://example.invalid'})]:
            request = urllib.request.Request(self.url + '/api/inventory', data=b'{}' if method == 'POST' else None, headers=headers, method=method)
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(request)
            self.assertEqual(caught.exception.code, 403)
            caught.exception.close()
        _, preview = self.post('/api/preview', b'sku,quantity\nWIDGET,14')
        with patch.object(self.server.inventory, 'apply', side_effect=sqlite3.IntegrityError('test failure')):
            status, failure = self.post('/api/apply', {'preview_id': preview['preview_id']})
        self.assertEqual(status, 500)
        self.assertNotIn('receipt_id', failure)
        self.assertEqual(self.post('/api/apply', {'preview_id': preview['preview_id']})[0], 200)

    def test_history_read_api(self):
        _, proposal = self.post('/api/preview', b'sku,quantity\nWIDGET,10')
        _, receipt = self.post('/api/apply', {'preview_id': proposal['preview_id']})
        for query in ['', '?sku=WIDGET', '?sku=WIDGET&limit=1']:
            with urllib.request.urlopen(self.url + '/api/receipts' + query) as response:
                self.assertEqual(json.load(response)['receipts'][0]['preview_id'], proposal['preview_id'])
        with urllib.request.urlopen(self.url + '/api/receipts?sku=widget') as response:
            self.assertEqual(json.load(response)['receipts'], [])
        with urllib.request.urlopen(self.url + '/api/receipts/' + proposal['preview_id']) as response:
            self.assertEqual(json.load(response), receipt)
        for path, expected in [('/api/receipts/missing', 404), ('/api/receipts?limit=51', 400), ('/api/receipts?sku=A&sku=B', 400), ('/api/receipts?cursor=bad', 400)]:
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(self.url + path)
            self.assertEqual(caught.exception.code, expected)
            caught.exception.close()

    def test_malformed_legacy_receipts_return_compatibility_error(self):
        _, proposal = self.post('/api/preview', b'sku,quantity\nA,1')
        _, receipt = self.post('/api/apply', {'preview_id': proposal['preview_id']})
        for broken in [dict(receipt, changes=[None]), {k: v for k, v in receipt.items() if k != 'unchanged_count'}]:
            with self.server.inventory.connection() as db:
                db.execute('UPDATE proposals SET receipt=? WHERE id=?', (json.dumps(broken), proposal['preview_id']))
            for route in ['/api/receipts', '/api/receipts/' + proposal['preview_id']]:
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    urllib.request.urlopen(self.url + route)
                self.assertEqual(caught.exception.code, 422)
                caught.exception.close()

    def test_structured_conflict_and_refresh_contract(self):
        _, proposal = self.post('/api/preview', b'sku,quantity\nWIDGET,14\nNEW-SKU,3')
        route = '/api/previews/' + proposal['preview_id'] + '/refresh'
        self.assertEqual(self.post(route, {})[0], 409)
        self.post('/api/demo-edit', {'sku': 'WIDGET', 'quantity': 9})
        status, conflict = self.post('/api/apply', {'preview_id': proposal['preview_id']})
        self.assertEqual(status, 409)
        self.assertEqual(conflict['conflicts'][0]['reviewed']['quantity'], 10)
        self.assertEqual(conflict['conflicts'][0]['live']['quantity'], 9)
        self.assertEqual(conflict['conflicts'][0]['requested'], 14)
        self.assertEqual(self.post(route, {'changes': []})[0], 400)
        status, child = self.post(route, {})
        self.assertEqual(status, 200)
        self.assertEqual(child['state'], 'pending')
        self.assertEqual(child['changes'][0]['before'], 9)
        self.assertEqual(self.post(route, {})[1], child)
        self.assertIsNone(self.server.inventory.receipt(child['preview_id']))
        _, receipt = self.post('/api/apply', {'preview_id': child['preview_id']})
        self.assertEqual(self.post(route, {})[1], {'state': 'applied', 'receipt': receipt})
