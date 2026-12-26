// Mail hosting engine: composes MailStore with the SMTP and IMAP servers,
// lifecycle-managed like the companion lane — stopped by default, operator-started.
import { MailStore } from './store.js';
import { SmtpServer } from './smtp.js';
import { ImapServer } from './imap.js';

export class MailEngine {
  constructor({ store, ledger = null, bus = null, cfg = {}, ca = null } = {}) {
    if (!store) throw new Error('MailEngine requires a store');
    this.ca = ca;
    this.mailStore = new MailStore({ store, ledger, bus });
    this.ledger = ledger;
    this.bus = bus;
    this.cfg = cfg;
    this.smtp = null;
    this.imap = null;
  }

  async start({ smtpPort = null, imapPort = null, host = '127.0.0.1', tlsCertName = null, tlsMode = 'implicit' } = {}) {
    if (this.smtp || this.imap) throw new Error('mail servers already running');
    if (!['implicit', 'starttls'].includes(tlsMode)) throw new Error(`unknown tlsMode "${tlsMode}" — implicit or starttls`);
    // TLS is opt-in and honest, in two real modes: implicit TLS (SMTPS/IMAPS pattern) or
    // STARTTLS negotiation (RFC 3207/2595 — plaintext listener, mid-session upgrade).
    // Missing CA or cert is a refusal with the reason, never silent plaintext fallback.
    let tlsOptions = null;
    let starttlsOptions = null;
    if (tlsCertName) {
      if (!this.ca) throw new Error('TLS requested but no local CA is wired into the mail lane');
      if (!this.ca.exists()) throw new Error('TLS requested but no local CA exists — create one in the TLS lane first');
      if (!this.ca.list().some((c) => c.name === tlsCertName)) throw new Error(`TLS requested but no certificate named "${tlsCertName}" — issue one first`);
      const bundle = this.ca.pemBundle(tlsCertName);
      const material = { key: bundle.key, cert: bundle.cert, minVersion: 'TLSv1.2' };
      if (tlsMode === 'starttls') starttlsOptions = material;
      else tlsOptions = material;
    }
    const smtp = new SmtpServer({ mailStore: this.mailStore, host, port: smtpPort || 0, ledger: this.ledger, bus: this.bus, tlsOptions, starttlsOptions });
    const imap = new ImapServer({ mailStore: this.mailStore, host, port: imapPort || 0, ledger: this.ledger, tlsOptions, starttlsOptions });
    const smtpAddr = await smtp.start();
    const imapAddr = await imap.start();
    this.smtp = smtp;
    this.imap = imap;
    this.ledger?.append('mail.servers.start', { smtp: smtpAddr, imap: imapAddr, tls: Boolean(tlsOptions), starttls: Boolean(starttlsOptions), tlsCertName: tlsCertName || null }, 'operator');
    return { smtp: smtpAddr, imap: imapAddr };
  }

  async stop() {
    const was = this.running();
    if (this.smtp) await this.smtp.stop().catch(() => {});
    if (this.imap) await this.imap.stop().catch(() => {});
    this.smtp = null;
    this.imap = null;
    if (was.smtp || was.imap) this.ledger?.append('mail.servers.stop', {}, 'operator');
    return { stopped: true };
  }

  running() {
    return {
      smtp: this.smtp ? { host: this.smtp.host, port: this.smtp.port, tls: Boolean(this.smtp.tlsEnabled), starttls: Boolean(this.smtp.starttlsEnabled) } : null,
      imap: this.imap ? { host: this.imap.host, port: this.imap.port, tls: Boolean(this.imap.tlsEnabled), starttls: Boolean(this.imap.starttlsEnabled) } : null,
    };
  }

  status() {
    return {
      running: this.running(),
      mailboxes: this.mailStore.listMailboxes(),
      capabilities: {
        smtp: new SmtpServer({ mailStore: this.mailStore }).capabilities(),
        imap: new ImapServer({ mailStore: this.mailStore }).capabilities(),
        lane: 'local mail hosting for hosted mailboxes only — loopback/LAN, no internet MX reception; implicit TLS (SMTPS/IMAPS pattern) and STARTTLS negotiation (RFC 3207/2595, real mid-session upgrade) are available with local-CA certs; the servers stop when the agency stops',
      },
    };
  }

  async shutdown() {
    await this.stop();
  }
}
