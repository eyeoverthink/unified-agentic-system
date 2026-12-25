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

  async start({ smtpPort = null, imapPort = null, host = '127.0.0.1', tlsCertName = null } = {}) {
    if (this.smtp || this.imap) throw new Error('mail servers already running');
    // TLS is opt-in and honest: implicit TLS (SMTPS/IMAPS pattern) with a local-CA cert.
    // Missing CA or cert is a refusal with the reason, never silent plaintext fallback.
    let tlsOptions = null;
    if (tlsCertName) {
      if (!this.ca) throw new Error('TLS requested but no local CA is wired into the mail lane');
      if (!this.ca.exists()) throw new Error('TLS requested but no local CA exists — create one in the TLS lane first');
      if (!this.ca.list().some((c) => c.name === tlsCertName)) throw new Error(`TLS requested but no certificate named "${tlsCertName}" — issue one first`);
      const bundle = this.ca.pemBundle(tlsCertName);
      tlsOptions = { key: bundle.key, cert: bundle.cert, minVersion: 'TLSv1.2' };
    }
    const smtp = new SmtpServer({ mailStore: this.mailStore, host, port: smtpPort || 0, ledger: this.ledger, bus: this.bus, tlsOptions });
    const imap = new ImapServer({ mailStore: this.mailStore, host, port: imapPort || 0, ledger: this.ledger, tlsOptions });
    const smtpAddr = await smtp.start();
    const imapAddr = await imap.start();
    this.smtp = smtp;
    this.imap = imap;
    this.ledger?.append('mail.servers.start', { smtp: smtpAddr, imap: imapAddr, tls: Boolean(tlsOptions), tlsCertName: tlsCertName || null }, 'operator');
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
      smtp: this.smtp ? { host: this.smtp.host, port: this.smtp.port, tls: Boolean(this.smtp.tlsEnabled) } : null,
      imap: this.imap ? { host: this.imap.host, port: this.imap.port, tls: Boolean(this.imap.tlsEnabled) } : null,
    };
  }

  status() {
    return {
      running: this.running(),
      mailboxes: this.mailStore.listMailboxes(),
      capabilities: {
        smtp: new SmtpServer({ mailStore: this.mailStore }).capabilities(),
        imap: new ImapServer({ mailStore: this.mailStore }).capabilities(),
        lane: 'local mail hosting for hosted mailboxes only — loopback/LAN, no internet MX reception; implicit TLS (SMTPS/IMAPS pattern) is available with local-CA certs, STARTTLS negotiation is not implemented; the servers stop when the agency stops',
      },
    };
  }

  async shutdown() {
    await this.stop();
  }
}
