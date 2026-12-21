// Browser Anti-Detection Identity Hygiene (OpenBot browser-identity.ts parity):
//   - Strips Electron/ and OpenBot/ tokens from User-Agent (preserving OpenBot/<ver> only on accounts.google.com)
//   - Synthesizes GREASEd Sec-CH-UA* client hints
//   - Tracks per-origin Accept-CH headers in a bounded 500-origin LRU cache

const MAX_ACCEPT_CH_ORIGINS = 500;

const GREASE_BRANDS = [
  ['Not(A:Brand', '99'],
  ['Not_A Brand', '24'],
  ['Not/A)Brand', '8'],
  ['Not-A.Brand', '99'],
];

/**
 * Strip Electron/ and OpenBot/ tokens from User-Agent.
 * Preserves OpenBot/<ver> only when targetUrl host is accounts.google.com.
 */
export function cleanUserAgent(ua, targetUrl = '') {
  let s = String(
    ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  );
  let host = '';
  if (targetUrl) {
    try { host = new URL(targetUrl).hostname.toLowerCase(); } catch { host = ''; }
  }
  s = s.replace(/\s*Electron\/[^\s]+/gi, '');
  if (host !== 'accounts.google.com') {
    s = s.replace(/\s*OpenBot\/[^\s]+/gi, '');
  }
  return s.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Extract Chromium major version from UA and synthesize GREASEd Sec-CH-UA* hints.
 */
export function buildSecChUa(ua, { platform = null, mobile = false, seed = 0 } = {}) {
  const s = String(ua || '');
  const m = s.match(/(?:Chrome|Chromium)\/(\d+)(?:\.[\d.]+)?/i);
  const major = m ? m[1] : '135';
  const fullVer = (s.match(/(?:Chrome|Chromium)\/([\d.]+)/i) || [])[1] || `${major}.0.0.0`;
  const [greaseBrand, greaseVer] = GREASE_BRANDS[Math.abs(seed | 0) % GREASE_BRANDS.length];

  let inferredPlatform = platform;
  if (!inferredPlatform) {
    if (/Windows/i.test(s)) inferredPlatform = 'Windows';
    else if (/Macintosh|Mac OS X/i.test(s)) inferredPlatform = 'macOS';
    else if (/Android/i.test(s)) inferredPlatform = 'Android';
    else if (/Linux/i.test(s)) inferredPlatform = 'Linux';
    else inferredPlatform = 'Windows';
  }

  const secChUa = `"${greaseBrand}";v="${greaseVer}", "Chromium";v="${major}", "Google Chrome";v="${major}"`;
  const fullList = `"${greaseBrand}";v="${greaseVer}.0.0.0", "Chromium";v="${fullVer}", "Google Chrome";v="${fullVer}"`;

  return {
    'Sec-CH-UA': secChUa,
    'Sec-CH-UA-Mobile': mobile ? '?1' : '?0',
    'Sec-CH-UA-Platform': `"${inferredPlatform}"`,
    'Sec-CH-UA-Full-Version-List': fullList,
    'Sec-CH-UA-Arch': '"x86"',
    'Sec-CH-UA-Bitness': '"64"',
  };
}

export class AcceptChCache {
  constructor(maxOrigins = MAX_ACCEPT_CH_ORIGINS) {
    this.maxOrigins = maxOrigins;
    this.map = new Map(); // origin -> Set<lowercase hint>
  }

  static originOf(url) {
    try { return new URL(String(url)).origin; } catch { return ''; }
  }

  record(url, acceptChHeader) {
    const origin = AcceptChCache.originOf(url);
    if (!origin || !acceptChHeader) return;
    const hints = new Set(
      String(acceptChHeader)
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    );
    if (!hints.size) return;
    if (this.map.has(origin)) this.map.delete(origin);
    this.map.set(origin, hints);
    while (this.map.size > this.maxOrigins) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }

  get(url) {
    const origin = AcceptChCache.originOf(url);
    if (!origin || !this.map.has(origin)) return [];
    const hints = this.map.get(origin);
    // Refresh LRU order
    this.map.delete(origin);
    this.map.set(origin, hints);
    return [...hints];
  }

  size() { return this.map.size; }
}

export class BrowserIdentity {
  constructor({ baseUa = null, maxOrigins = MAX_ACCEPT_CH_ORIGINS } = {}) {
    this.baseUa = baseUa || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 OpenBot/0.92.0 Electron/34.0.0';
    this.acceptCh = new AcceptChCache(maxOrigins);
  }

  headersForRequest(url, extraHeaders = {}) {
    const ua = cleanUserAgent(this.baseUa, url);
    const ch = buildSecChUa(ua);
    const out = {
      'User-Agent': ua,
      'Sec-CH-UA': ch['Sec-CH-UA'],
      'Sec-CH-UA-Mobile': ch['Sec-CH-UA-Mobile'],
      'Sec-CH-UA-Platform': ch['Sec-CH-UA-Platform'],
    };
    const requested = this.acceptCh.get(url);
    for (const h of requested) {
      if (h === 'sec-ch-ua-full-version-list') out['Sec-CH-UA-Full-Version-List'] = ch['Sec-CH-UA-Full-Version-List'];
      if (h === 'sec-ch-ua-arch') out['Sec-CH-UA-Arch'] = ch['Sec-CH-UA-Arch'];
      if (h === 'sec-ch-ua-bitness') out['Sec-CH-UA-Bitness'] = ch['Sec-CH-UA-Bitness'];
    }
    return { ...out, ...extraHeaders };
  }

  recordResponseHeaders(url, headers) {
    if (!headers) return;
    const val = typeof headers.get === 'function'
      ? headers.get('accept-ch')
      : (headers['accept-ch'] || headers['Accept-CH']);
    if (val) this.acceptCh.record(url, val);
  }
}
