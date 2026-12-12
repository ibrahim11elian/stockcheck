# Stockcheck

Preview the change. Prove what applied.

A local stock-count reconciliation prototype. Every CSV quantity is an absolute
target count. All inventory and fixtures are synthetic; do not upload production data.

## Run

Requires Python 3.9 or newer; no third-party dependencies.

```sh
# From the project root
python3 server.py
```

Open http://127.0.0.1:8765. Stop with Ctrl-C. The default ignored database is
`stockcheck.sqlite3` beside `server.py`. It persists across restarts. To start a
fresh demo without deleting an existing database, use a new database filename:

```sh
python3 server.py --db /tmp/stockcheck-fresh-demo.sqlite3 --port 8766
```

Open http://127.0.0.1:8766 for that command. Choose another new filename if it
already exists. The app always binds to 127.0.0.1; there are no remotes or deployment.
The second-tab editor is deliberately visible and bypasses approval for demo edits.

## Browser demo

1. On a fresh database, live stock is WIDGET=10 and STEADY=5.
2. Upload `fixtures/duplicates.csv`, click **Inspect CSV**. All five duplicate
   occurrences are errors; confirmation is disabled.
3. Choose `fixtures/update.csv`, click **Inspect CSV**. Inspect WIDGET 10→14,
   NEW-SKU absent→3 and STEADY 5→5 unchanged.
4. Open **demo editor in second tab**. Save WIDGET=9.
5. In the first tab, confirm the pending batch. The conflict message says nothing
   applied. Live stock stays WIDGET=9, STEADY=5; NEW-SKU remains absent.
6. Click **Inspect CSV** again. Inspect WIDGET 9→14, then explicitly confirm.
7. The receipt shows the actual changes and one unchanged SKU separately.
   Click **Retry confirmation · verify same receipt**: the receipt ID, timestamp,
   fingerprint and changes remain the same, without a second application.

A response lost before the receipt renders can be retried with the same enabled
Confirm button. A conflict invalidates that preview and requires another inspection.

## CSV contract

Exact header `sku,quantity`; UTF-8, optional UTF-8 BOM; ordinary CSV quoting and
CRLF supported through Python's `csv` parser. No mapping or normalization.
SKU: 1–64 Unicode code points, case-sensitive exact match, no edge whitespace,
control, format or line/paragraph separator characters. Unicode normalization is
not performed, so composed and decomposed forms are distinct. Leading SKU zeros
are preserved. Quantity: 1–7 ASCII digits, integer 0–1000000; leading zeros accepted.
Blank physical lines are ignored and counted. Empty cells, whitespace records,
wrong field counts, malformed quoting and header-only files are errors. Error
numbers identify the starting physical line of the record. Maximum 64 KiB raw
bytes and 500 nonblank data records. Every duplicate occurrence is blocked,
including rows that also have field-count or quantity errors. Any error blocks
confirmation of the entire file.

## Consistency and receipt

Server-stored proposals bind exact SKU, stable row ID and monotonic version.
New rows record expected absence. All affected rows, including unchanged rows,
are checked under SQLite `BEGIN IMMEDIATE` before any inventory write. An edit
away and back still changes the version. A stale batch writes nothing and
creates no receipt. Fresh preview and explicit confirmation are required.

Apply accepts only the preview ID; replacement values are rejected by HTTP.
A successful receipt and the inventory changes commit in the same transaction.
Duplicate confirmation and retry after reopening return the stored receipt.
Receipts include actual before/after changes, separate unchanged count, UTC
timestamp, source SHA-256 fingerprint, receipt ID and preview ID. A conflict is
an error response, never a successful receipt. Failed-attempt history is not stored.

## Verification

```sh
python3 -m unittest -v
node --check web/app.js
```

Node is optional and only used for this JavaScript syntax check, not to run the app.
Tests use temporary databases and include rollback after a forced mid-apply failure,
change-away/back, overlapping creates, concurrent duplicate confirmation, HTTP
payload binding, stale zero writes and durable receipt retry.

## Prototype limits

Loopback demo only; no authentication, production integrations, deletion, rollback
engine, role system, generic mapping, runtime AI or fuzzy matching. Proposals and
receipts are retained locally without expiry or cleanup. Direct database edits that
skip version updates are outside the app's supported write paths. A database lock
lasting beyond the SQLite timeout returns a retryable HTTP 503; retry the same
preview ID safely. No scale or production-readiness claim.