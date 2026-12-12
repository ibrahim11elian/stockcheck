import argparse
import json
import re
import socket
import sqlite3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from history import CompatibilityError, history_options
from stock import Conflict, Invalid, Inventory
from csv_preview import MAX_BYTES

ROOT = Path(__file__).parent


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def local_host(self):
        return self.headers.get('Host') == f'127.0.0.1:{self.server.server_port}'

    def respond(self, status, payload):
        encoded = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(encoded)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        if not self.local_host():
            return self.respond(403, {'error': 'Use the local app origin.'})
        if self.path.startswith('/api/receipts'):
            return self.get_receipts()
        if self.path == '/api/inventory':
            return self.respond(200, self.server.inventory.inventory())
        files = {'/': ('index.html', 'text/html'), '/app.js': ('app.js', 'text/javascript'),
                 '/style.css': ('style.css', 'text/css'), '/demo': ('demo.html', 'text/html')}
        if self.path not in files:
            return self.respond(404, {'error': 'Not found'})
        filename, mime = files[self.path]
        content = (ROOT / 'web' / filename).read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Content-Length', str(len(content)))
        self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(content)

    def get_receipts(self):
        try:
            if len(self.path) > 4096:
                raise ValueError('History query is too long.')
            route = urlsplit(self.path)
            if route.path == '/api/receipts':
                options = history_options(parse_qs(route.query, keep_blank_values=True, errors='strict'))
                return self.respond(200, self.server.inventory.history(options))
            identity = route.path.removeprefix('/api/receipts/')
            if route.query or route.path != '/api/receipts/' + identity or not identity or '/' in identity:
                raise ValueError('Invalid receipt detail path.')
            receipt = self.server.inventory.receipt(identity)
            return self.respond(200, receipt) if receipt is not None else self.respond(404, {'error': 'Receipt not found.'})
        except CompatibilityError as error:
            self.respond(422, {'error': str(error)})
        except (ValueError, UnicodeError) as error:
            self.respond(400, {'error': str(error)})
        except sqlite3.DatabaseError:
            self.respond(503, {'error': 'History unavailable. Retry loading history.'})

    def request_body(self):
        if self.headers.get('Transfer-Encoding'):
            raise Invalid('Transfer encoding is unsupported.')
        declared = self.headers.get('Content-Length', '')
        if not re.fullmatch(r'[0-9]{1,10}', declared):
            raise Invalid('A valid Content-Length is required.')
        length = int(declared)
        content = self.rfile.read(min(length, MAX_BYTES + 1))
        if length > MAX_BYTES:
            raise Invalid('Request must be at most 64 KiB.')
        if len(content) != length:
            raise Invalid('Request body was incomplete.')
        return content

    def do_POST(self):
        expected_host = f'127.0.0.1:{self.server.server_port}'
        if not self.local_host() or self.headers.get('Origin') not in (None, f'http://{expected_host}'):
            return self.respond(403, {'error': 'Use the local app origin.'})
        try:
            content = self.request_body()
            if self.path == '/api/preview':
                return self.respond(200, self.server.inventory.preview(content))
            payload = json.loads(content)
            if not isinstance(payload, dict):
                raise Invalid('Expected a JSON object.')
            refresh_route = re.fullmatch(r'/api/previews/([0-9a-f-]{36})/refresh', self.path)
            if refresh_route:
                if payload:
                    raise Invalid('Refresh accepts only the preview ID in the URL and an empty JSON object.')
                return self.respond(200, self.server.inventory.refresh_proposal(refresh_route[1]))
            if self.path == '/api/apply':
                if set(payload) != {'preview_id'} or not isinstance(payload['preview_id'], str):
                    raise Invalid('Apply accepts only a preview_id; approved values are stored on the server.')
                return self.respond(200, self.server.inventory.apply(payload['preview_id']))
            if self.path == '/api/demo-edit':
                if set(payload) != {'sku', 'quantity'} or not isinstance(payload['sku'], str) or type(payload['quantity']) is not int:
                    raise Invalid('Demo edit requires a SKU and integer quantity.')
                self.server.inventory.demo_edit(payload['sku'], payload['quantity'])
                return self.respond(200, {'saved': True})
            return self.respond(404, {'error': 'Not found'})
        except socket.timeout:
            self.respond(408, {'error': 'Request timed out. Retry the request.'})
        except sqlite3.OperationalError:
            self.respond(503, {'error': 'Database unavailable. Retry the request; for confirmation use the same preview ID.'})
        except sqlite3.DatabaseError:
            self.respond(500, {'error': 'Database request failed. For confirmation, retry the same preview ID safely.'})
        except CompatibilityError as error:
            self.respond(422, {'error': str(error)})
        except Conflict as error:
            self.respond(409, {'error': str(error), 'requires_preview': error.code in ('stale_proposal', 'proposal_superseded'),
                               'code': error.code, 'conflicts': error.conflicts})
        except (Invalid, ValueError, UnicodeDecodeError) as error:
            self.respond(400, {'error': str(error)})


def make_server(database, port):
    inventory = Inventory(database)
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    server.inventory = inventory
    return server


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Synthetic local Stockcheck demo')
    parser.add_argument('--db', default=str(ROOT / 'stockcheck.sqlite3'))
    parser.add_argument('--port', type=int, default=8765)
    args = parser.parse_args()
    server = make_server(args.db, args.port)
    print(f'Stockcheck: http://127.0.0.1:{server.server_port}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
