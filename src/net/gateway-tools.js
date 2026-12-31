// Agent-tool registration for the public gateway and ACME client.

export function registerGatewayTools(registry, { gateway, acme }) {
  if (!registry) return;
  const reg = (def) => registry.register({ category: 'gateway', risk: 'safe', ...def });

  if (gateway) {
    reg({
      name: 'gateway_start',
      risk: 'approval',
      description: 'Start the public gateway: HTTP→HTTPS redirect on port 80, TLS termination with SNI routing on port 443. Requires real DNS and port access — no pretend success.',
      params: {
        type: 'object',
        properties: {
          httpPort: { type: 'number', description: 'HTTP port (default 80)' },
          tlsPort: { type: 'number', description: 'TLS port (default 443)' },
          host: { type: 'string', description: 'Bind address (default 0.0.0.0)' },
        },
      },
      run: (params = {}) => gateway.start(params),
    });

    reg({
      name: 'gateway_stop',
      description: 'Stop the public gateway. Ports verifiably close.',
      params: { type: 'object', properties: {} },
      run: () => gateway.stop(),
    });

    reg({
      name: 'gateway_vhost_add',
      risk: 'approval',
      description: 'Add a virtual host: map a domain to a loopback backend through the gateway. Backend must be loopback — plaintext beyond the gateway is the honest architecture.',
      params: {
        type: 'object',
        required: ['domain', 'backendPort'],
        properties: {
          domain: { type: 'string' },
          backendPort: { type: 'number' },
          certSource: { type: 'string', enum: ['local-ca', 'acme'], description: 'Certificate source (default local-ca)' },
          certName: { type: 'string', description: 'Certificate name (default: domain)' },
          name: { type: 'string' },
        },
      },
      run: (params = {}, ctx = {}) => gateway.addVhost({ ...params, actor: ctx.agentId || 'operator' }),
    });

    reg({
      name: 'gateway_vhost_remove',
      description: 'Remove a virtual host from the gateway.',
      params: { type: 'object', required: ['domain'], properties: { domain: { type: 'string' } } },
      run: ({ domain } = {}, ctx = {}) => gateway.removeVhost(domain, ctx.agentId || 'operator'),
    });

    reg({
      name: 'gateway_issue_cert',
      risk: 'approval',
      timeoutMs: 120000,
      description: 'Request a Let\'s Encrypt certificate for a gateway vhost via ACME HTTP-01. Port 80 must be reachable from the internet. Owner DNS must point at this machine.',
      params: { type: 'object', required: ['domain'], properties: { domain: { type: 'string' } } },
      run: ({ domain } = {}, ctx = {}) => gateway.issueCert(domain, ctx.agentId || 'operator'),
    });

    reg({
      name: 'gateway_status',
      description: 'Gateway status: listening ports, virtual hosts, certificate state, traffic counters, and the honest capability boundary.',
      params: { type: 'object', properties: {} },
      run: () => gateway.status(),
    });
  }

  if (acme) {
    reg({
      name: 'acme_account_create',
      risk: 'approval',
      description: 'Create a Let\'s Encrypt ACME account. One-time setup. Email is optional but recommended for expiry notices.',
      params: { type: 'object', properties: { email: { type: 'string' }, staging: { type: 'boolean' } } },
      run: (params = {}, ctx = {}) => acme.createAccount({ ...params, actor: ctx.agentId || 'operator' }),
    });

    reg({
      name: 'acme_status',
      description: 'ACME client status: account, issued certificates, and capability boundary.',
      params: { type: 'object', properties: {} },
      run: () => ({
        hasAccount: !!acme.accountUrl,
        certs: acme.list(),
        capabilities: acme.capabilities(),
      }),
    });
  }
}
