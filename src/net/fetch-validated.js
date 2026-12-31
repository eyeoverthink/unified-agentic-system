// Shared validated fetch: sandbox-checked, redirect-following, byte-limited, exact accounting.
// Single home for the network-validation discipline so absorb ingestion and the browser
// lane enforce identical rules — duplication of security-critical fetch logic is worse
// than a shared module.
export const REDIRECT_LIMIT = 4;

export async function readLimited(response, maxBytes, label) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes (declared ${declared})`);
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > maxBytes) throw new Error(`${label} exceeds ${maxBytes} bytes`);
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw error;
  }
  return Buffer.concat(chunks);
}

export async function validatedFetch(rawUrl, { sandbox, identity = null, maxBytes, label, accept = '*/*', name = 'absorb' }) {
  let current = String(rawUrl || '').trim();
  if (!current) throw new Error('url required');
  for (let redirectCount = 0; redirectCount <= REDIRECT_LIMIT; redirectCount += 1) {
    const check = await sandbox.checkNetwork(current, { allowLoopback: true, requireAllowlist: false });
    if (!check.allow) throw new Error(`${name} network blocked: ${check.reason}`);
    const headers = identity?.headersForRequest(check.url.href, { accept }) || { accept };
    const response = await fetch(check.url.href, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
    identity?.recordResponseHeaders(check.url.href, response.headers);
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`${label} redirect had no location`);
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      current = new URL(location, check.url).href;
      if (redirectCount === REDIRECT_LIMIT) throw new Error(`${label} exceeded ${REDIRECT_LIMIT} redirects`);
      continue;
    }
    if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
    const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const body = await readLimited(response, maxBytes, label);
    return { finalUrl: check.url.href, status: response.status, mime, body, headers: response.headers };
  }
  throw new Error(`${label} redirect resolution failed`);
}
