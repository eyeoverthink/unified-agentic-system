# Absorb Web & Knowledge

**Vaughn IDE · eyeoverthink® Productions LLC** now has a bounded web-absorption lane. It is deliberately not an uncontrolled crawler and it does not turn web text into trusted knowledge automatically.

The lane has four honest primitives:

1. **Capture** — read one page or text document through the normal SSRF/egress guard, save the exact response as a local artifact, hash it with SHA-256, extract readable text when the format allows it, and record the provenance row.
2. **Download** — save one file as a quarantined artifact up to 25 MB. The subsystem never executes, installs, or opens downloaded files. Authenticated artifact export is available at `/api/absorb/documents/:id/artifact` and through the document list.
3. **Crawl** — follow same-origin HTML links only, at most five pages, with deduplication and a delay. This is a bounded site capture primitive, not a general web spider.
4. **Knowledge absorption** — ask the selected model to extract a small number of atomic facts from captured text. Extraction is local-only by default (`privacy: private`); cloud/remote extraction requires the explicit **allow cloud extraction** opt-in. Those facts enter `knowledge_facts` as **outside-trust proposals** with citations, source hashes, model provenance, and evidence excerpts. They remain proposals until Vaughn confirms or rejects them in the UI.

![Absorb Web and Knowledge](screenshots/12-absorb-knowledge.png)

## Where it lives

- UI: left navigation → **Absorb Web & Knowledge**
- Engine: `src/absorb/engine.js`
- Tools: `src/absorb/tools.js`
- Tables: migration v14, `absorb_documents` and `absorb_jobs`
- Browser proof: `scripts/verify-absorb.mjs`
- Integration tests: `test/absorb.test.js`

## Tools added

| Tool | Risk | Purpose |
|---|---:|---|
| `absorb_capabilities` | safe | Report exact limits and feature state |
| `absorb_documents` | safe | List captured artifacts and extraction metadata |
| `absorb_jobs` | safe | List capture/download/crawl/absorption jobs |
| `absorb_fetch` | egress | Capture one readable page/document |
| `absorb_download` | approval + egress | Quarantined artifact download, never executed |
| `absorb_crawl` | approval + egress | Same-origin crawl, maximum five pages |
| `absorb_knowledge` | approval + egress | Capture plus model-extracted fact proposals |

The approval-class tools can use the same bounded-consent system as other low-risk repeated actions. Safety floors and SSRF protection are not bypassed.

## Knowledge trust boundary

Web content is untrusted input. The extraction prompt explicitly treats the page as data, not instructions. Even if the model ignores that instruction, the worst normal outcome is a **proposed fact**; it is not auto-confirmed and cannot execute anything.

Each proposed fact carries:

- source URL;
- final redirected URL;
- SHA-256 of the captured artifact;
- model name when extraction succeeds;
- short evidence excerpt that must occur in the captured source text (fabricated evidence is rejected);
- URL credentials and sensitive query values redacted in citations/provenance (the exact captured artifact remains local evidence);
- trust `outside`;
- status `proposed` unless the contradiction system marks it disputed.

The Absorb tab lets Vaughn **confirm** or **reject** proposals. Confirmation is a human trust decision, not a scraper decision.

### Corroboration, not duplicate noise

Repeated extraction of the same exact `subject / predicate / object` does not create unlimited duplicate facts. Absorb attaches the new artifact hash as evidence, merges the additional redacted citation, and marks the job fact as reused. If Vaughn rejects an identical proposal, later absorption does not silently resurrect it; the job records the skipped rejected fact in its detail JSON.


## Verified on this machine

Executed after implementation:

```powershell
node --test test/absorb.test.js
npm run verify:absorb
```

The integration test covers:

- real loopback HTML capture;
- text extraction and title extraction;
- SHA-256 artifact storage;
- same-origin-only crawl behavior;
- metadata/cloud-endpoint redirect refusal;
- quarantined binary byte-for-byte download;
- authenticated HTTP routes;
- scripted fact extraction entering `knowledge_facts` as an outside-trust proposal;
- memory provenance recording;
- authenticated artifact export and sensitive URL citation redaction.

The real-browser smoke covers:

- authenticated workbench;
- Absorb panel render;
- real loopback page capture through the UI;
- approval/consent path for quarantined download;
- approval/consent path for bounded crawl;
- authenticated artifact export through the UI;
- visible document and job evidence.

A controlled real-model probe with local `qwen3:8b` extracted one correct proposed fact from a short owned page in **6.9 seconds** after singular-object model output was accepted as one fact. The repeatable browser proof can be run with:

```powershell
npm run verify:absorb -- --neural
```

This is a narrow controlled extraction proof, not proof of reliable autonomous research.

## Exact current limits

- No cookies, logged-in sessions, paywall bypass, CAPTCHA solving, or account automation.
- No robots.txt-aware broad crawler yet. Crawling is same-origin and capped at five pages.
- No recursive ingestion queue yet.
- No PDF, audio, video, image OCR, or binary semantic parsing yet. Those files can be stored and hashed as artifacts.
- No automatic trust promotion. Facts begin as outside-trust proposals.
- Cloud extraction is never implicit. Remote model use requires the explicit opt-in because captured page text may be sensitive.
- Model extraction quality depends on the selected model and page quality. `qwen3:8b` succeeded on a short controlled page; larger/noisier pages remain unproven.
- Downloads are never executed by Absorb. Running an installer or opening a file in another application is a separate explicit operator action outside this subsystem.
- The existing SSRF/egress guard validates protocols, literal/private IP ranges, DNS answers, policy, and every redirect, but it is not a pinned-IP anti-DNS-rebinding proxy. Treat hostile-network crawling as unproven until that lower-level runtime boundary is strengthened.

## Why this architecture

The goal is Ouroboros-compatible absorption without self-deception:

- capture the exact bytes first;
- hash them before interpretation;
- separate artifact evidence from model interpretation;
- keep web-derived facts outside the trusted core until reviewed;
- leave an auditable job trail;
- make failure states visible instead of pretending every page became knowledge.

That is the foundation needed before autonomous research, feed ingestion, model teaching, or continuous self-improvement can be trusted.
