// Manual redirect-following fetch used where hidden redirects would otherwise cross a
// trust boundary before the application had a chance to inspect them. Every hop is
// validated before connection; credentials never silently cross origins.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);

function headerEntries(headers) {
  if (!headers) return [];
  if (headers instanceof Headers) return [...headers.entries()];
  if (Array.isArray(headers)) return headers;
  if (typeof headers === 'object') return Object.entries(headers);
  return [];
}

function headersForOrigin(headers, sameOrigin) {
  const out = {};
  for (const [key, value] of headerEntries(headers)) {
    if (value === undefined || value === null) continue;
    const cleanKey = String(key).toLowerCase();
    if (!sameOrigin && SENSITIVE_HEADERS.has(cleanKey)) continue;
    out[cleanKey] = String(value);
  }
  return out;
}

function validateRedirectShape(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('redirect target is not a valid URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('redirect target must be http or https');
  if (parsed.username || parsed.password) throw new Error('URLs with embedded credentials are refused');
  return parsed;
}

/**
 * Follow GET redirects manually.
 *
 * Returns `{ response, finalUrl, redirects }`; the caller still owns response-body reading.
 * `validateUrl(url)` may be async and is executed before every connection. Sensitive
 * headers are sent only to the exact origin of the first URL; a redirect back to that
 * origin restores them, while a different origin receives none.
 */
export async function fetchFollowingRedirects(rawUrl, {
  fetchImpl = fetch,
  headers = null,
  signal = null,
  maxRedirects = 4,
  validateUrl = null,
} = {}) {
  let currentParsed = validateRedirectShape(rawUrl);
  const initialOrigin = currentParsed.origin;
  const initialProtocol = currentParsed.protocol;
  let redirects = 0;
  for (;;) {
    if (validateUrl) await validateUrl(currentParsed.href);
    const response = await fetchImpl(currentParsed.href, {
      method: 'GET',
      headers: headersForOrigin(headers, currentParsed.origin === initialOrigin),
      redirect: 'manual',
      ...(signal ? { signal } : {}),
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentParsed.href, redirects };
    }
    const location = response.headers?.get?.('location');
    if (!location) return { response, finalUrl: currentParsed.href, redirects };
    if (redirects >= maxRedirects) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error(`exceeded ${maxRedirects} redirects`);
    }
    const nextParsed = validateRedirectShape(new URL(location, currentParsed).href);
    if (initialProtocol === 'https:' && nextParsed.protocol === 'http:') {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      throw new Error('redirect downgrade from https to http is refused');
    }
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    currentParsed = nextParsed;
    redirects += 1;
  }
}
