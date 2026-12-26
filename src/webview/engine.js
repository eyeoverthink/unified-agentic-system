// The in-app browser kernel: operator-facing navigation, extraction, scraping, downloading.
// Exactness discipline: extraction is byte-deterministic — same page bytes produce the same
// extraction object byte-for-byte. History is an exact state machine: entries array + index,
// back/forward move the index, navigating after back truncates forward entries — textbook
// semantics, byte-verified. This is NOT a rendering engine — extraction produces a reading
// view, disclosed honestly.
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, sha256 } from '../core/util.js';
import { htmlToText } from '../tools/builtin.js';
import { validatedFetch } from '../net/fetch-validated.js';
import { extractLinks } from '../absorb/engine.js';

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
const MAX_HISTORY = 200;
const MAX_IMAGES = 100;
const MAX_HEADINGS = 200;
const MAX_META = 100;

function decodeBasicEntities(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function collapseWs(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

// Deterministic extraction — every collection in strict document order, no timestamps,
// no randomness: identical input bytes yield byte-identical JSON.
export function extractPage(html, finalUrl) {
  const source = String(html || '');

  const titleMatch = source.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? collapseWs(decodeBasicEntities(titleMatch[1].replace(/<[^>]+>/g, ''))).slice(0, 240) : '';

  const meta = [];
  {
    const re = /<meta\s+([^>]*?)\/?>/gi;
    let m;
    while ((m = re.exec(source)) && meta.length < MAX_META) {
      const attrs = m[1];
      const name = (attrs.match(/(?:name|property)\s*=\s*["']([^"']+)["']/i) || [])[1];
      const content = (attrs.match(/content\s*=\s*["']([^"']*)["']/i) || [])[1];
      if (name && content !== undefined) meta.push({ name: name.toLowerCase(), content: decodeBasicEntities(content).slice(0, 500) });
    }
  }

  const headings = [];
  {
    const re = /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi;
    let m;
    while ((m = re.exec(source)) && headings.length < MAX_HEADINGS) {
      const text = collapseWs(decodeBasicEntities(m[2].replace(/<[^>]+>/g, '')));
      if (text) headings.push({ level: Number(m[1]), text: text.slice(0, 300) });
    }
  }

  const images = [];
  {
    const re = /<img\s+([^>]*?)\/?>/gi;
    let m;
    while ((m = re.exec(source)) && images.length < MAX_IMAGES) {
      const attrs = m[1];
      const src = (attrs.match(/src\s*=\s*["']([^"']+)["']/i) || [])[1];
      const alt = (attrs.match(/alt\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
      if (src) {
        let resolved = src;
        try { resolved = new URL(decodeBasicEntities(src), finalUrl).href; } catch { /* keep raw */ }
        images.push({ src: resolved, alt: collapseWs(decodeBasicEntities(alt)).slice(0, 300) });
      }
    }
  }

  const links = extractLinks(source, finalUrl, { sameOriginOnly: false });
  const text = htmlToText(source).replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();

  return { url: finalUrl, title, meta, headings, links, images, text };
}

export class WebviewEngine {
  constructor({ home, sandbox, identity = null, store = null, ledger = null } = {}) {
    this.home = home;
    this.sandbox = sandbox;
    this.identity = identity;
    this.store = store;
    this.ledger = ledger;
    this.artifactRoot = path.join(home, 'browser-downloads');
    fs.mkdirSync(this.artifactRoot, { recursive: true });
    // The exact history state machine: entries + index. index === -1 means empty.
    this.entries = [];
    this.index = -1;
  }

  #snapshot(extraction, fetched) {
    return {
      url: extraction.url,
      title: extraction.title,
      mime: fetched?.mime || '',
      bytes: fetched?.body?.length ?? 0,
      extraction,
    };
  }

  async navigate(rawUrl, { actor = 'operator' } = {}) {
    const fetched = await validatedFetch(rawUrl, {
      sandbox: this.sandbox, identity: this.identity, maxBytes: MAX_PAGE_BYTES, label: 'browser navigation', name: 'browser',
    });
    const html = fetched.mime.includes('html') || fetched.mime.startsWith('text/') ? fetched.body.toString('utf8') : '';
    if (!html) throw new Error(`browser navigation: not a readable page (mime ${fetched.mime}) — use download for binary resources`);
    const extraction = extractPage(html, fetched.finalUrl);
    // Exact state machine: navigating truncates forward entries beyond the current index.
    this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push(this.#snapshot(extraction, fetched));
    if (this.entries.length > MAX_HISTORY) this.entries = this.entries.slice(-MAX_HISTORY);
    this.index = this.entries.length - 1;
    this.ledger?.append('webview.navigate', { actor, url: extraction.url, title: extraction.title, bytes: fetched.body.length });
    return this.state();
  }

  back() {
    if (this.index <= 0) throw new Error('browser history: no back entry');
    this.index -= 1;
    return this.state();
  }

  forward() {
    if (this.index >= this.entries.length - 1) throw new Error('browser history: no forward entry');
    this.index += 1;
    return this.state();
  }

  state() {
    const current = this.index >= 0 ? this.entries[this.index] : null;
    return {
      index: this.index,
      depth: this.entries.length,
      canBack: this.index > 0,
      canForward: this.index >= 0 && this.index < this.entries.length - 1,
      // Positions and urls of the full stack — deterministic ordering, index-exact.
      stack: this.entries.map((e, i) => ({ position: i, url: e.url, title: e.title })),
      current,
    };
  }

  async scrape(rawUrl, { actor = 'operator' } = {}) {
    const fetched = await validatedFetch(rawUrl, {
      sandbox: this.sandbox, identity: this.identity, maxBytes: MAX_PAGE_BYTES, label: 'browser scrape', name: 'browser',
    });
    const html = fetched.mime.includes('html') || fetched.mime.startsWith('text/') ? fetched.body.toString('utf8') : '';
    if (!html) throw new Error(`browser scrape: not a readable page (mime ${fetched.mime})`);
    const extraction = extractPage(html, fetched.finalUrl);
    this.ledger?.append('webview.scrape', { actor, url: fetched.finalUrl, title: extraction.title });
    return { ...extraction, mime: fetched.mime, bytes: fetched.body.length };
  }

  async download(rawUrl, { actor = 'operator' } = {}) {
    const fetched = await validatedFetch(rawUrl, {
      sandbox: this.sandbox, identity: this.identity, maxBytes: MAX_DOWNLOAD_BYTES, label: 'browser download', name: 'browser',
    });
    const hash = sha256(fetched.body);
    let ext = '.bin';
    try {
      const candidate = path.extname(new URL(fetched.finalUrl).pathname).toLowerCase();
      if (/^\.[a-z0-9]{1,10}$/.test(candidate)) ext = candidate;
    } catch { /* keep .bin */ }
    const filename = `${hash}${ext}`;
    const full = path.join(this.artifactRoot, filename);
    if (!fs.existsSync(full)) fs.writeFileSync(full, fetched.body);
    const artifact = {
      sha256: hash,
      artifactPath: path.relative(this.home, full).replace(/\\/g, '/'),
      bytes: fetched.body.length,
      mime: fetched.mime,
      finalUrl: fetched.finalUrl,
    };
    this.ledger?.append('webview.download', { actor, url: fetched.finalUrl, sha256: hash, bytes: artifact.bytes });
    return artifact;
  }

  capabilities() {
    return {
      navigation: true,
      extraction: 'deterministic reading view — title/meta/headings/links/images/text in strict document order',
      rendering: false,
      renderingHonesty: 'the reading view is extracted structure, NOT a pixel rendering engine — no CSS layout, no JavaScript execution',
      history: 'exact state machine — back/forward index semantics, forward truncation on navigation',
      downloads: `content-addressed sha256 artifacts up to ${MAX_DOWNLOAD_BYTES} bytes`,
      scrape: true,
    };
  }
}
