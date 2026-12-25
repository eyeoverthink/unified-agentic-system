# Field Advisor — recognition and advice specific to every text field

The field advisor is the always-on layer Vaughn asked for: it watches text fields across the
IDE, recognizes **what the content actually is**, and gives useful advice pertaining directly
to that field. It is not a generic linter and not a chatbot — every piece of advice is tied
to evidence: the filesystem, the specification of the format, or the semantics of the field.

> **Honest bounds, visible in the popover itself: advice only — never edits, never
> auto-applies, local-only.** Recognition is deterministic and dependency-free; no model is
> required and no content leaves the machine. The advisor operates inside this workbench —
> system-wide field watching in other applications would need the desktop bridge and does
> not exist.

## What it recognizes

| Type | Examples | Advice given |
|---|---|---|
| cron | `0 3 * * *`, `@daily` | human meaning ("runs at 03:00"), flood warnings for every-minute schedules |
| URL | `https://…`, `http://127.0.0.1:8790/` | loopback-vs-LAN reachability (critical for companion/phone fields), plain-HTTP warnings, YouTube/GitHub lane hints |
| path | `C:\…`, `/…`, `./…` | **real filesystem evidence**: exists? directory or file? git repo? Node project? missing-path warnings; system-directory danger |
| JSON | `{"a": 1}` | validity, error position with context, trailing-comma and single-quote hints |
| shell command | `git push --force`, `rm -rf`, `curl … \| bash` | danger recognition with fleet-rule citation, supply-chain install notes |
| email | `vaughn@example.com` | placeholder-domain warnings, channel-lane notes |
| datetime | `2026-12-25T10:00` | relative-time meaning, naive-timezone warnings |
| IP/port | `0.0.0.0:8790` | wildcard-bind warnings (loopback is this system's deliberate default), privileged-port notes, invalid octet errors |
| color | `#3a7bd5`, `rgb(…)` | validity confirmation |
| error text | `TypeError: …`, `ENOENT`, tracebacks | root-cause hints (null vs. shape, file locks on Windows), links to the Ouroboros judgment lane |
| code | JS/Python/Rust/SQL/HTML… | language detection, eval/innerHTML/hardcoded-secret danger recognition |
| intent prose | "please build me…" | honest routing advice — measurable outcomes beat vague improvement |

Range validation is real: `99 99 99 99 99` is **not** cron. Prose is not force-recognized —
when nothing matches, the advisor says nothing rather than performing recognition theater.
Input over 20 000 characters is truncated **and the truncation is declared** in the popover.

## Field-specific awareness

The advisor reads the field's context — its `data-advice` attribute, name, id, placeholder,
label, and section heading — and detects **mismatches**: a URL typed into a cron field
produces "this field is for cron input, but the content recognizes as url". Correct content
in a matching field produces no noise.

## Using it

It is always on. Type in any field and the popover appears with recognition type, confidence,
and up to five advice items. The **Advisor on/off** toggle in the sidebar footer disables it
honestly per session — while disabled, nothing is analyzed, verified in browser tests.

Escape dismisses the popover. It never steals focus and never intercepts keystrokes.

Agent tool: `advise_text` (deterministic, no approval risk) — agents can use the same
recognition engine when reasoning about user input. HTTP: `POST /api/advise`.

## Verification

- `node --test test/advisor.test.js` — recognition correctness across all types, mismatch
  specificity, honest bounds (no theater, declared truncation, evidence-sourced advice).
- `npm run verify:advisor` — real-browser smoke: cron meaning, force-push danger, real
  filesystem existence evidence, missing-path warning, invalid JSON in a neutral field,
  prose not misrecognized, toggle disables honestly, server route contract.
