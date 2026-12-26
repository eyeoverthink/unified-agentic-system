# Agent instructions for unified-agentic-system

## Verification discipline

- Never claim verification that was not executed. README/matrix claims must correspond to actual runs in the current session.
- Run gates SERIALLY. Never run the test suite, matrix, rubric, or capture script in parallel with each other — load-dependent flakes result (desktop-bridge PowerShell timeouts, capture timing, embedding cold-loads). The matrix itself runs rows serially for this reason.
- `npm test` (full suite), `npm run verify:all` (matrix), `npm run rubric` are the three authoritative gates, in that order, serially.
- Verification scripts that start an HTTP server must close it with `server.closeAllConnections?.()`, `server.closeIdleConnections?.()`, and `server.close()` — keep-alive connections otherwise hold the Node event loop open and the process hangs (this once cost a 480s matrix timeout).

## Test invocation

- The authoritative suite is `npm test`, which enforces `--test-concurrency=1`. NEVER run bare `node --test` as a gate — it parallelizes test files, self-saturates the machine, and produces rotating flakes in time-budgeted lanes (skill sandbox budgets, PowerShell bridge startups). Those flakes are invocation artifacts, not product bugs.

## Codebase landmines (learned the hard way)

- `Store` in `src/storage/db.js` is variadic: `run(sql, ...params)`. Passing an array silently binds wrong/NULL values in SQLite — no error, just corrupt data. Audit every new DB call.
- Never do JS file surgery through Python string/regex writes — shell escaping corrupts content. Use the edit tool for JS/TS files. If Python must patch a file: `open(..., encoding='utf-8')` on BOTH read and write (Windows python defaults to cp1252 — non-ASCII patch content silently writes single-byte cp1252 characters like 0x97 for em-dash, corrupting the file's UTF-8 validity even when the roundtrip of existing bytes is lossless). This corruption then breaks the read/write tools themselves ("file is not valid UTF-8"). Verify with a fatal UTF-8 decode after any python patch.
- Child processes inheriting `NODE_TEST_CONTEXT` suppress nested `node --test` runs. Use the env-scrubbing pattern in `src/ouroboros/loop.js` (also in `src/hosting/engine.js`) when spawning subprocess verification.
- Windows fixture cleanup hits EPERM because git spawns detached auto-gc children — test cleanup must be retrying best-effort hygiene, never a test failure.
- Tool registration contract is `{ name, description, params, risk, run }` — `run` is mandatory, `params` is a JSON-schema object. Check `src/agents/manager-tools.js` for precedent before writing new tool files.
- Migrations are append-only in `MIGRATIONS` in `src/storage/db.js`. Never edit an already-shipped migration; existing databases would never receive the corrected tables.
- ffmpeg on Windows: use explicit font files (e.g. `C:/Windows/Fonts/arial.ttf`) for drawtext — fontconfig resolution fails. `-ss` before `-i` resets the output timeline, so `-to` measures from the seek point — translate end positions into computed durations.
- UI busy-cycle race (caused repeated rotating matrix flakes): in the workbench components, action output text is written BEFORE the busy cycle completes (`refresh()` + `setBusy(false)` happen after). A verifier that keys on output text and immediately clicks the next action can hit a still-disabled button, which silently no-ops — the lane then fails later with the PREVIOUS step's stale output misread as the current step's error. Verifiers must synchronize on button state (`disabled === false`, see `clickWhenReady` in `scripts/verify-tls.mjs`) or on artifacts/row content that only exists post-cycle, never click blind after an output-text wait. Relatedly: assertions on output regions must clear or key off content unique to the step being proven — the same output element reused across steps makes passes vacuous (the vaughn-ide consent test passed on the first run's stale bytes for months).

## Honesty conventions

- Every lane declares its honest boundary in the UI itself (sky-pill warn badges), in its docs file, and in tool descriptions — agents must not be able to claim capabilities that do not exist.
- Refusals are features: SSRF guards, port conflicts, zero-frame recordings, and unsafe operations refuse loudly rather than degrade silently.
- `git push` finished work directly to `main` — no PRs, no CI anywhere in this ecosystem.
