# Creations & Export — verified operator guide

![Creations & Export](screenshots/17-creations-export.png)

Creations & Export is the making lane: every file you and your agents produce — code, web pages, media, circuits, fabrication parts — cataloged with real format metadata, frozen into hash-verified snapshots, and exported as tar.gz archives with embedded integrity manifests. **A moment can be a business**: capture it, prove it, ship it.

## What is real and verified

| Capability | Status | Proof |
|---|---|---|
| Dependency-free TAR writer/reader (ustar + GNU longname), block-aligned, checksum-verified | Real | `test/creations.test.js` RUB-CREATE-01 |
| tar.gz roundtrip byte-identical through node:zlib | Real | RUB-CREATE-01 |
| Corrupted-header detection refuses bad archives | Real | RUB-CREATE-01 |
| Kind detection across 9 kinds (code/web/media/circuit/fabrication/document/data/archive/other) | Real | RUB-CREATE-02 |
| Binary STL parsing — triangle count from real bytes, truncation honestly detected | Real | RUB-CREATE-02 |
| ASCII STL facet counting | Real | RUB-CREATE-02 |
| G-code analysis — layers, filament, move counts, X/Y/Z bounds from real slicer-format content | Real | RUB-CREATE-02 |
| OpenSCAD module counting, KiCad s-expression detection, image dimensions | Real | RUB-CREATE-02 |
| Registration versioning — unchanged detection, version increments on real edits | Real | RUB-CREATE-02 |
| Tamper verification — intact/modified/missing against recorded sha256 | Real | RUB-CREATE-02/03 |
| Snapshot capture with per-file sha256 manifest, hash of manifest | Real | RUB-CREATE-03 |
| Snapshot diff — added/removed/changed/unchanged by hash | Real | RUB-CREATE-03 |
| Export as tar.gz with embedded `MANIFEST.json`; read-back verification before finalize | Real | RUB-CREATE-03 |
| **Drift exclusion** — files modified since capture are honestly excluded, never silently shipped | Real | RUB-CREATE-03 |
| Atomic finalize — no `.tmp` residue | Real | RUB-CREATE-03 |
| Browser-verified UI: scan, metadata, capture, export, download through authenticated route, independent archive verification | Real | `npm run verify:creations` |

## Using it

- **Scan workspace** catalogs everything in the workspace into the registry (64 MB/file cap, hidden dirs and `node_modules` skipped).
- **Capture snapshot** freezes the current workspace state into a signed manifest — every file hashed.
- **Export tar.gz** on a snapshot ships only files that still match their snapshot hashes. The archive is read back and re-verified before it finalizes. Download it from the snapshot row or `/api/exports/<file>`.
- **Export creations of kind** ships a filtered slice (e.g. all `fabrication` parts) with the same verification.
- **Verify** on a creation checks the live file against its registered hash. **Verify disk** on a snapshot reports intact/modified/missing across the whole moment.

## Honest boundaries

- **This is not a slicer, printer driver, circuit simulator, or renderer.** STL/G-code parsing is real metadata extraction, not printability validation. There is no fabrication execution.
- **Not version control.** Snapshots are verifiable moments, not branches or history. Diff compares two captured moments.
- **Not continuous sync or backup.** Capture is explicit; nothing watches the disk.
- Files over 64 MB are listed in snapshots but excluded from archive bytes.
- Hidden directories and `node_modules` are excluded by design.
- Export of a snapshot includes only files still byte-identical to capture time — by design, a snapshot export is a truthful artifact of that moment, not of whatever the disk looks like now.

## API surface

| Route | Method | Purpose |
|---|---|---|
| `/api/creations/capabilities` | GET | stats + boundary + caps |
| `/api/creations` | GET | list registry (`?kind=`, `?project=`) |
| `/api/creations/register` | POST | register one file |
| `/api/creations/scan` | POST | scan workspace subtree |
| `/api/creations/:id/verify` | GET | hash-check live file |
| `/api/creations/export` | POST | export filtered registry slice |
| `/api/snapshots` | GET/POST | list / capture `{ label?, dir? }` |
| `/api/snapshots/diff` | GET | `?a=&b=` compare two snapshots |
| `/api/snapshots/:id/verify` | GET | verify snapshot against live disk |
| `/api/snapshots/:id/export` | POST | verified tar.gz export |
| `/api/exports/:file` | GET | download a finished archive (no traversal) |

## Agent tools (9)

`creations_scan`, `creations_register`, `creations_list`, `creations_verify`, `snapshots_capture`, `snapshots_list`, `snapshots_diff`, `snapshots_export`, `creations_export` — mutations that cost disk/registry writes are approval-gated.

## Where things live

- `src/creations/tarball.js` — dependency-free tar/gzip.
- `src/creations/registry.js` — catalog, kind detection, format metadata.
- `src/creations/snapshots.js` — snapshots, diff, verified export.
- `web/components/creations-hub.js` — the operator surface.
- `test/creations.test.js`, `scripts/verify-creations.mjs` — the proofs.
