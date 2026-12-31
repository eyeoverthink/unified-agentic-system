// Agent-tool registration for local mail hosting.

export function registerMailTools(registry, { mail }) {
  if (!registry || !mail) return;
  const reg = (def) => registry.register({ category: 'mail', risk: 'safe', ...def });

  reg({
    name: 'mail_servers_start',
    description: 'Start the local SMTP and IMAP servers (loopback). Pass tlsCertName for TLS with a local-CA cert — missing CA/cert refuses honestly, never silent plaintext fallback. tlsMode selects implicit TLS (SMTPS/IMAPS pattern, default) or starttls (RFC 3207/2595 real mid-session upgrade on a plaintext listener). Accepts mail ONLY for hosted mailboxes — never an open relay by construction; no internet MX reception.',
    params: { type: 'object', properties: { tlsCertName: { type: 'string' }, tlsMode: { type: 'string', enum: ['implicit', 'starttls'] } } },
    run: async (params = {}, ctx = {}) => mail.start({ tlsCertName: params.tlsCertName || null, tlsMode: params.tlsMode || 'implicit' }),
  });

  reg({
    name: 'mail_servers_stop',
    description: 'Stop the local SMTP and IMAP servers.',
    params: { type: 'object', properties: {} },
    run: async () => mail.stop(),
  });

  reg({
    name: 'mail_mailbox_create',
    description: 'Create a hosted mailbox. Returns the generated credential exactly once — only its hash persists. Store it; it cannot be recovered.',
    params: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'localpart@domain, e.g. vaughn@local' },
        displayName: { type: 'string' },
      },
      required: ['address'],
    },
    run: (params = {}, ctx = {}) => mail.mailStore.createMailbox({ address: params.address, displayName: params.displayName, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'mail_mailboxes',
    description: 'List hosted mailboxes with message counts and quota usage, plus server running state and the honest protocol subset.',
    params: { type: 'object', properties: {} },
    run: () => mail.status(),
  });

  reg({
    name: 'mail_messages',
    description: 'List messages in a hosted mailbox INBOX (metadata only — no raw bodies in list views).',
    params: {
      type: 'object',
      properties: { mailbox: { type: 'string', description: 'address or id' } },
      required: ['mailbox'],
    },
    run: (params = {}) => {
      const mb = mail.mailStore.getMailbox(params.mailbox);
      if (!mb) throw new Error('mailbox not found');
      return { mailbox: mb.address, messages: mail.mailStore.listMessages(mb.id) };
    },
  });

  reg({
    name: 'mail_read',
    description: 'Read one message in full by uid, including raw RFC822 content.',
    params: {
      type: 'object',
      properties: { mailbox: { type: 'string' }, uid: { type: 'number' } },
      required: ['mailbox', 'uid'],
    },
    run: (params = {}) => {
      const mb = mail.mailStore.getMailbox(params.mailbox);
      if (!mb) throw new Error('mailbox not found');
      const msg = mail.mailStore.fetchByUid(mb.id, 'INBOX', Number(params.uid));
      if (!msg) throw new Error(`no message uid ${params.uid}`);
      return msg;
    },
  });
}
