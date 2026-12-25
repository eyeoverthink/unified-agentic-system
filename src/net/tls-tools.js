// Agent-tool registration for TLS termination.

export function registerTlsTools(registry, { ca, tlsProxy }) {
  if (!registry || !ca || !tlsProxy) return;
  const reg = (def) => registry.register({ category: 'tls', risk: 'safe', ...def });

  reg({
    name: 'tls_ca_create',
    description: 'Create the local certificate authority (real RSA+x509 through openssl). One-time; refuses to overwrite. Self-signed — clients must explicitly trust it; no public PKI exists or is pretended.',
    params: { type: 'object', properties: { commonName: { type: 'string' }, days: { type: 'number' } } },
    run: (params = {}, ctx = {}) => {
      const res = ca.create({ ...params, actor: ctx.agentId || 'agent' });
      return { fingerprint: res.info.fingerprint, subject: res.info.subject, notAfter: res.info.notAfter };
    },
  });

  reg({
    name: 'tls_cert_issue',
    description: 'Issue a service certificate signed by the local CA, with SANs. Chain is openssl-verified before success is claimed.',
    params: {
      type: 'object',
      properties: { name: { type: 'string' }, commonName: { type: 'string' }, sans: { type: 'array', items: { type: 'string' } }, days: { type: 'number' } },
      required: ['name'],
    },
    run: (params = {}, ctx = {}) => {
      const res = ca.issue({ ...params, actor: ctx.agentId || 'agent' });
      return { name: res.name, fingerprint: res.info.fingerprint, issuer: res.info.issuer, notAfter: res.info.notAfter };
    },
  });

  reg({
    name: 'tls_proxy_start',
    description: 'Start a TLS-terminating reverse proxy: TLS 1.2+ on the public port, plaintext to a loopback backend. Certificates come from the local CA. Honest architecture: termination here, plaintext behind on loopback.',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string' }, certName: { type: 'string' }, listenPort: { type: 'number' },
        backendPort: { type: 'number' },
      },
      required: ['certName', 'backendPort'],
    },
    run: async (params = {}, ctx = {}) => tlsProxy.start({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'tls_proxy_stop',
    description: 'Stop a TLS proxy. The port verifiably closes.',
    params: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: (params = {}, ctx = {}) => tlsProxy.stop(params.id, ctx.agentId || 'agent'),
  });

  reg({
    name: 'tls_status',
    description: 'List the CA (fingerprint, expiry), issued certificates, and proxies with live counters. Includes the honest capability boundary.',
    params: { type: 'object', properties: {} },
    run: () => ({
      ca: ca.exists() ? ca.inspect(ca.caPaths().cert) : null,
      certs: ca.list(),
      proxies: tlsProxy.list(),
      capabilities: tlsProxy.capabilities(),
    }),
  });
}
