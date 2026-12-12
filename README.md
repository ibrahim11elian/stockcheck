# Stockcheck

Preview the change. Prove what applied.

Stockcheck compares a CSV from a physical stocktake with the existing recorded
count for each exact SKU in its local SQLite inventory. The app starts with
synthetic demo stock; it is not connected to a warehouse or an inventory service.
All inventory and fixtures are synthetic. Do not upload production data.

Workers physically recount stock because returns, damage, missed transactions,
miscounts and other mistakes can make the records drift from what is on the shelf.
Use Stockcheck for a stocktake, a store recount or a count correction. Each CSV
quantity is an absolute count to record, not an amount to add or subtract. This is
not real-time stock tracking or a delivery/receiving workflow.

For example, the database records 10 units and a worker counts 14. The preview
shows 10→14. If the recorded count changes to 9 before confirmation, 9 is the newer
recorded value—not proof that there are physically 9 units. Investigate which count
is correct before replacing it. Stockcheck rejects the stale batch without writing
anything, then lets you generate a fresh preview from the saved CSV intent and
explicitly confirm again after checking it. Refresh is not a decision about which
physical count is true.

Built with the Python standard library, SQLite and plain HTML/CSS/JavaScript.

## Run

Requires Python 3.9 or newer; no third-party dependencies. From the project root:

```sh
python3 server.py
```

Open http://127.0.0.1:8765. Stop with Ctrl-C. The default ignored database is
`stockcheck.sqlite3` beside `server.py`; inventory, proposals and receipts persist
across restarts. Startup upgrades the supported v1 schema transactionally.

For a fresh demo without deleting an existing database, choose an unused filename:

```sh
python3 server.py --db /tmp/stockcheck-v2-demo.sqlite3 --port 8768
```

Open http://127.0.0.1:8768. If that database already exists, choose a different
filename. The server always binds to 127.0.0.1. No remotes or deployment are needed.

## Demo: history and safe conflict recovery

1. On a fresh database, live stock is WIDGET=10 and STEADY=5.
2. Choose `fixtures/duplicates.csv`, then **Inspect CSV**. All five duplicate
   occurrences are errors; confirmation is disabled.
3. Choose `fixtures/update.csv`. Inspect WIDGET 10→14, NEW-SKU absent→3 and
   STEADY unchanged. Click **Confirm 2 changes**, then **Re-send this confirmation**:
   the same receipt comes back, with the same ID and time.
4. Reload the page, or restart the server using the same database. **Import
   history** lists that success. Filter exact `STEADY`: it matches the unchanged
   row. Filter `steady`: it does not match, and the page offers `STEADY` instead.
   Open the original receipt from history; its `#receipt/<preview id>` link
   survives a reload.
5. WIDGET is now 14 after the successful import. Open **Demo editor (new tab)** from the
   side menu, set WIDGET=10 and save. In the first
   tab choose `fixtures/recovery.csv`, which adds RECOVERY-NEW=3 and requests
   WIDGET=14 while STEADY stays 5. Inspect the proposed changes.
6. In the demo editor set WIDGET=9 and save. Confirm the pending first-tab batch.
   The returned screen shows WIDGET as you reviewed 10, live now 9, CSV proposes 14.
   Nothing applies: WIDGET stays 9 and RECOVERY-NEW remains absent.
7. Click **Generate fresh preview** without uploading again. The moved WIDGET row
   is highlighted (9→14, was 10 and +4). Refresh alone changes no inventory.
8. Explicitly confirm again: the button names the moved change,
   **Confirm batch · WIDGET +5**. Inspect the stamped receipt and separate
   unchanged count. **Re-send this confirmation** returns the identical receipt.

For a version-only conflict, inspect a proposal, change WIDGET away from its
reviewed quantity and back in the demo tab, then confirm. Equal quantities still
conflict because the version changed. History records successful imports only.

## CSV contract

Exact header `sku,quantity`; UTF-8 with optional BOM; ordinary CSV quoting and
CRLF supported through Python's `csv` parser. No mapping or normalization.
SKU: 1–64 Unicode code points, exact case-sensitive matching, no edge whitespace,
control/format or line/paragraph separators. Composed/decomposed Unicode forms
remain distinct; leading SKU zeros are preserved. Quantity: 1–7 ASCII digits,
integer 0–1000000; leading zeros accepted. Blank physical lines are ignored and
counted. Empty cells, whitespace records, bad field counts, malformed quoting,
empty/header-only files and every duplicate occurrence are blocked. Maximum 64 KiB
raw bytes and 500 nonblank data records. Errors identify the record's starting
physical line. Any error prevents confirmation of the whole file.

## History and receipts

History reads existing successful receipts after reload/restart. Exact SKU filtering
includes every original accepted row, even when unchanged. Pagination defaults to
20 and allows 1–50 results; **Load older receipts** appends the next page. Sorting uses
normalized UTC applied time plus receipt UUID as tie-break, newest first. Reload
starts a fresh live listing; it is not a frozen snapshot or strict commit-order
feed. Clock-regressed imports may appear only after reload. History scans stored
successes in Python; page limits bound response size, not scan cost.

Receipt detail returns the stored successful record, never recomputed live stock.
Receipts include actual before/after changes, separate unchanged count, UTC time,
original CSV SHA-256, receipt/preview IDs and resulting IDs/versions. Legacy optional
metadata may be unavailable; unknown sort evidence is never invented. Unsupported
history records produce explicit 422 rather than silently disappearing.

## Consistency and recovery

Stored proposals bind exact SKU, stable identity and monotonic version. New SKUs
must still be absent; unchanged rows are checked too. Apply accepts only the preview
ID. All checks, inventory writes and successful receipt storage share one SQLite
`BEGIN IMMEDIATE` transaction. Any stale row rejects the entire batch with zero
writes. Duplicate confirmation or a lost-response retry returns the saved receipt.

Conflict responses include every mismatch, explicit absence versus zero,
reviewed/live identity and version, and requested quantity. The browser displays
reviewed/live/requested quantities and the conflict reason. They describe live stock at rejection,
not a guarantee that it stays current. Refresh uses server-stored validated intent
and the original fingerprint; no file re-upload or browser replacement values.
It creates a new immutable proposal and always requires explicit confirmation.

Current proposals cannot refresh; applied proposals return their receipt. A stale
parent has one unique saved successor. Repeated refresh returns that same successor
or its receipt when applied. A saved successor can itself be stale; confirm rejects
it and refreshing that successor creates the next generation. If it has already
been superseded, the response says so and the UI offers to load its next successor.
The old parent is never rewritten and cannot be applied once superseded.

Invalid/unsupported legacy pending shapes return 422 and require re-upload. Existing
successful receipt retry remains available without rewriting its original blobs.
No failed-attempt history is stored. See [architecture and transaction diagrams](ARCHITECTURE.md).

## Verification

```sh
python3 -m unittest -v
node --check web/app.js
```

Node is optional, used only for the JavaScript syntax check. Tests use temporary
synthetic databases and cover strict CSV validation, exact-SKU history membership
including unchanged rows, pagination, all-or-nothing stale rejection, concurrent
creation and confirmation, saved receipt retry, refresh lineage and legacy migration.
The suite checks backend behavior and HTTP responses; the browser's navigation and
rendering also need entry-point checks.

## Prototype limits

Loopback only; no authentication, production integrations, deletion, undo/rollback
engine, roles, generic mapping, runtime AI or fuzzy matching. The visible demo
editor deliberately bypasses approval and prevents treating this as ready for
public hosting. Proposals and receipts have no retention cleanup. Direct database
edits skipping version updates are unsupported.

Database write failures map to retryable/classified responses; retry confirmation
using the same preview ID. Unexpected exceptions or inventory-read database errors
can still close a request. Very large direct uploads may reset the connection;
normal browser uploads are checked for size before sending. Screen-reader behavior,
real-device interaction and emulated-viewport keyboard operation remain unverified.
No production-readiness or scale claim; no deployment was performed.
