// Tool registrations for the in-app browser lane — navigation, extraction, scraping, downloading.
export function registerWebviewTools(registry, webview) {
  if (!registry || !webview) return;

  registry.register({
    name: 'webview_navigate',
    category: 'webview',
    description: 'Navigate the in-app browser to a URL: validated fetch, deterministic reading-view extraction (title/meta/headings/links/images/text in document order), exact history push. Not a rendering engine — no CSS layout or JavaScript execution.',
    params: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: async ({ url } = {}) => await webview.navigate(url, { actor: 'agent' }),
  });

  registry.register({
    name: 'webview_back',
    category: 'webview',
    description: 'Move the browser history index back one entry — exact state-machine semantics, refuses at the boundary.',
    params: { type: 'object', properties: {} },
    run: () => webview.back(),
  });

  registry.register({
    name: 'webview_forward',
    category: 'webview',
    description: 'Move the browser history index forward one entry — exact state-machine semantics, refuses at the boundary.',
    params: { type: 'object', properties: {} },
    run: () => webview.forward(),
  });

  registry.register({
    name: 'webview_state',
    category: 'webview',
    description: 'Read the exact browser state: history stack with positions, current index, back/forward availability, the current page extraction.',
    params: { type: 'object', properties: {} },
    run: () => webview.state(),
  });

  registry.register({
    name: 'webview_scrape',
    category: 'webview',
    description: 'Scrape a URL into deterministic structured extraction (title/meta/headings/links/images/text, document order) without touching browsing history.',
    params: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: async ({ url } = {}) => await webview.scrape(url, { actor: 'agent' }),
  });

  registry.register({
    name: 'webview_download',
    category: 'webview',
    description: 'Download any URL into a content-addressed sha256-verified artifact — exact byte accounting, binary-safe, bounded to 25 MiB.',
    params: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: async ({ url } = {}) => await webview.download(url, { actor: 'agent' }),
  });

  registry.register({
    name: 'webview_capabilities',
    category: 'webview',
    description: 'Report the in-app browser capabilities and honest limits (reading view, not a pixel rendering engine).',
    params: { type: 'object', properties: {} },
    run: () => webview.capabilities(),
  });
}
