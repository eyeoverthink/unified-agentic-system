# Feeds — verified operator guide

![Feeds](screenshots/16-feeds.png)

Feeds is the subscription lane: public RSS/Atom/YouTube feeds with real previews, deduplicated polling, and read/flag state — no login scraping, no posting, no recommendation inference.

## What is real and verified

| Capability | Status | Proof |
|---|---|---|
| Dependency-free RSS 2.0 parsing (items, enclosures, CDATA, entities) | Real | `test/feeds.test.js` RUB-FEEDS-01 |
| Dependency-free Atom parsing incl. YouTube feeds (`yt:videoId`, `media:group`, thumbnails) | Real | RUB-FEEDS-01 |
| Correct entity/CDATA pipeline — escaped text survives as text, CDATA markup strips to text | Real | RUB-FEEDS-01 |
| Subscribe validates parseability with one real fetch — unparseable subscriptions refused | Real | RUB-FEEDS-02 |
| Dedupe-across-polls by guid/link/title hash, database-unique | Real | RUB-FEEDS-02 |
| Read/flag state, mark-all-read, unsubscribe-keeps-items | Real | RUB-FEEDS-02 |
| Redirect following, error surfacing, 4 MB mid-stream cap | Real | RUB-FEEDS-02/03 |
| Loopback feed urls refused by default in production | Real | RUB-FEEDS-02 |
| Browser-verified UI: subscribe, items, poll, read state | Real | `npm run verify:feeds` |
| **Live YouTube production feed** through the production pipeline | Real | `npm run verify:feeds -- --live` |

The live proof (executed 2025-12-25): subscribed to real YouTube production XML (Linus Tech Tips channel) — 15 items parsed with thumbnails, correct titles/published dates, and dedupe-verified repoll. No API key, no login, no quota — YouTube's public `feeds/videos.xml`.

## Using it

- **Any RSS/Atom feed**: paste the feed URL into Subscribe.
- **YouTube channels**: need the canonical channel id (`UC…`). Find it in the channel page source or a video page (`channel_id` meta). Paste into the YouTube form. Playlist ids (`PL…`) also work.
- Poll manually with **Poll all feeds now** or per-feed. Items arrive deduplicated; read/flag state is yours.

## Honest boundaries

- **Public feeds only.** No login-based feeds, no private YouTube subscriptions, no "later" or watch-history sync. Anything behind a login is out of scope by design.
- **No posting, no commenting, no liking.** This lane is read-only consumption.
- **No full-text extraction.** You get the summary/description the feed publishes; the link opens in your real browser.
- **No automatic polling yet.** Poll is manual/tool-driven; a scheduler cadence can be added through the automation lane but is not wired by default.
- **Thumbnails hotlink** to the publisher's CDN (e.g. `i.ytimg.com`); the browser fetches them directly. If a thumbnail host is unreachable the card still renders the text.
- Feed XML is parsed as data and rendered as escaped text — never as executable HTML.

## API surface

| Route | Method | Purpose |
|---|---|---|
| `/api/feeds/capabilities` | GET | stats + boundary + caps |
| `/api/feeds` | GET/POST | list / subscribe `{ url }` |
| `/api/feeds/youtube` | POST | subscribe by `{ channelId | playlistId | user }` |
| `/api/feeds/poll` | POST | poll one or all `{ feedId? }` |
| `/api/feeds/:id/unsubscribe` | POST | unsubscribe (items stay) |
| `/api/feeds/:id/read-all` | POST | mark all items read |
| `/api/feeds/items` | GET | items (`?feedId=`, `?read=`, `?flagged=`, `?limit=`) |
| `/api/feeds/items/:id/mark` | POST | `{ read?, flagged? }` |

## Agent tools (6)

`feeds_subscribe` (approval), `feeds_list`, `feeds_poll` (approval), `feeds_items`, `feeds_mark`, `feeds_unsubscribe` — agents can read and organize feeds; subscribing and polling cost real network and stay approval-gated.

## Where things live

- `src/feeds/engine.js` — parser + engine.
- `src/feeds/tools.js` — agent tools.
- `web/components/feeds-hub.js` — the operator surface.
- `test/feeds.test.js`, `scripts/verify-feeds.mjs` — the proofs.
