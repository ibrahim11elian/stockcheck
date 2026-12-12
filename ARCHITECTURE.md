# Stockcheck architecture

The application remains a local, synthetic prototype. Python's standard library
serves HTML/CSS/JavaScript and SQLite; there is no framework, external service,
background worker or separate repository/service layer.

```mermaid
flowchart LR
    UI["Browser: upload, diff, conflict, receipt, history"] --> HTTP["server.py: loopback HTTP and request validation"]
    DEMO["Second-tab demo editor: direct synthetic edit"] --> HTTP
    HTTP --> INV["stock.py: Inventory operations and SQLite access"]
    HTTP --> HISTORY["history.py: query/cursor validation"]
    INV --> CSV["csv_preview.py: strict CSV and exact diff"]
    INV --> RECORDS["history.py: successful receipt reads"]
    INV --> PROPOSALS["proposals.py: stored intent validation and migration"]
    INV --> DB[("SQLite: inventory + proposals")]
```

The demo editor deliberately bypasses approval while increasing versions. It is
available only through the loopback app. Browser state is transient; successful
receipts and proposals live in SQLite. History/detail do not write inventory.

## Stored records

`inventory`: immutable row `id`, exact BINARY unique `sku`, `quantity`, monotonic
`version`. There are no application delete or rename paths.

`proposals`: `id`, immutable JSON `changes`, nullable successful JSON `receipt`,
nullable `refreshed_from`. The JSON envelope stores all accepted rows, including
unchanged rows, and the original file's `source_sha256`. Each row records exact
SKU, reviewed quantity/identity/version, absolute target quantity and change kind.
The receipt stores actual changes, separate unchanged count, original fingerprint,
UTC applied time, receipt/preview IDs and resulting identities/versions.

A unique, non-partial index `proposals_refresh_parent` enforces at most one child
per non-null parent. History needs no new index. Schema version is SQLite
`PRAGMA user_version=1`; version 0 is the supported v1 schema.

## Apply transaction

```mermaid
flowchart TD
    A["POST /api/apply: preview_id only"] --> B["BEGIN IMMEDIATE"]
    B --> C{"Saved receipt exists?"}
    C -->|Yes| R["Return original receipt; no inventory writes"]
    C -->|No| D{"Already has successor?"}
    D -->|Yes| S["409 superseded: load saved successor"]
    D -->|No| E["Validate stored intent; compare every row"]
    E --> F{"Any identity/version/absence mismatch?"}
    F -->|Yes| G["Collect all reviewed/live/requested conflicts; rollback; 409"]
    F -->|No| H["Write changed/new inventory rows"]
    H --> I["Store successful receipt in same transaction"]
    I --> J["COMMIT, then return receipt"]
```

No receipt is produced for a rejected batch. All checks precede all writes;
unchanged rows are checked too. Any failure during writes or receipt storage rolls
back the transaction. A lost response retries the same preview ID and receives the
saved receipt. Direct SQL edits that skip version changes are unsupported.

## Refresh transaction

```mermaid
flowchart TD
    A["POST /api/previews/:id/refresh with empty JSON object"] --> B["BEGIN IMMEDIATE; load parent"]
    B --> C{"Saved successor exists?"}
    C -->|Yes| D["Return immediate child: pending, superseded with child/next IDs, or its saved receipt"]
    C -->|No| E{"Parent already applied?"}
    E -->|Yes| F["Return original receipt"]
    E -->|No| G["Validate persisted exact intent + original fingerprint"]
    G --> H{"Parent currently stale?"}
    H -->|No| I["409 proposal_current; no new proposal"]
    H -->|Yes| J["Recompute before/after against current inventory snapshot"]
    J --> K["Insert new proposal ID with unique refreshed_from; COMMIT"]
    K --> L["Browser shows snapshot; requires separate explicit confirmation"]
```

Refresh never applies inventory and never rewrites its parent. Lost-response or
concurrent refresh returns the same immediate child identity. If that child has a
successor of its own, return an explicit superseded state and require another load
action rather than presenting it as confirmable. A saved child may have become stale:
the response is a saved snapshot, not a freshness guarantee. Confirm rejects it;
refreshing that child creates the next generation. Applied successors are shown
as receipts, never as pending confirmations.

Conflict values describe the snapshot observed at rejected confirmation. Absence
has an explicit `present=false` and null quantity; zero is a real count. A newer
version with equal quantities is labelled as an edit since review. Missing or
replaced identities are represented separately, even though supported app writes
do not delete or replace rows.

## History semantics

`GET /api/receipts`: default 20, maximum 50 rows per page. Optional exact `sku`
filter checks all original proposal rows, including unchanged rows. Sort by
normalized UTC applied time, then canonical receipt UUID descending. The opaque,
validated cursor carries that pair and is bound to the exact filter. Unknown or
repeated query parameters and malformed cursors return 400. Query length is capped.

This is a live applied-time list, not a frozen snapshot or strict commit-order
feed. Reload discovers newly applied imports. Clock-regressed imports may appear
only on a new listing. Reads parse/scan stored successes in Python; page size bounds
the response, not scan cost. No SQLite JSON extension is required.

`GET /api/receipts/:preview_id` returns the original stored successful receipt,
without reconstructing it from current inventory. Unknown/pending IDs return 404.

## Compatibility and migration

Startup checks user_version before any mutation and validates the refresh-lineage
column/index markers during migration. This is not a full structural audit of
arbitrary externally modified v1 inventory/proposal tables. Initialization, migration
and seeding share one `BEGIN IMMEDIATE` transaction. Version 0 adds nullable
`refreshed_from`, creates its unique index and sets version 1. Existing JSON blobs
remain unchanged; repeated startup validates the version 1 column and index.
Unknown versions or inconsistent refresh-lineage markers fail explicitly. Failed migration rolls
back DDL, seeds and version changes before the HTTP server is created.

Successful v1 receipts can omit optional resulting identity/version or source/time
metadata for detail/retry. History requires valid applied time and receipt ID to
sort; one unsupported record blocks the entire history listing with explicit 422
rather than being silently omitted or given invented sort evidence. Detail and
receipt retry remain available where their stored format is supported. A bare-list legacy proposal can support history membership for an already
applied receipt, but cannot safely refresh/apply as pending without the original
source fingerprint. Unsupported pending shapes return 422 and require re-upload.

## Publication boundary

This release is not a hosted-service hardening release. The server binds to
127.0.0.1 and checks Host on GET and POST. POST accepts an absent Origin or the
exact local origin; GET does not inspect Origin. There is no authentication, retention cleanup,
production data handling or deployment configuration. The unauthenticated demo
editor is intentional locally and blocks treating this app as ready for public
hosting. Screen-reader behavior and real-device interaction remain unverified.
