// Mail hosting engine: composes MailStore with the SMTP and IMAP servers,
// lifecycle-managed like the companion lane — stopped by default, operator-started.
import { MailStore } from './store.js';
import { SmtpServer } from './smtp.js';
import { ImapServer } from './imap.js';

export class MailEngine {
  constructor({ store, ledger = null, bus = null, cfg = {} } = {}) {
    if (!store) throw new Error('MailEngine requires a store');
    this.mailStore = new MailStore({ store, ledger, bus });
    this.ledger = ledger;
    this.bus = bus;
    this.cfg = cfg;
    this.smtp = null;
    this.imap = null;
  }

  async start({ smtpPort = null, imapPort = null, host = '127.0.0.1' } = {}) {
    if (this.smtp || this.imap) throw new Error('mail servers already running');
    const smtp = new SmtpServer({ mailStore: this.mailStore, host, port: smtpPort || 0, ledger: this.ledger, bus: this.bus });
    const imap = new ImapServer({ mailStore: this.mailStore, host, port: imapPort || 0, ledger: this.ledger });
    const smtpAddr = await smtp.start();
    const imapAddr = await imap.start();
    this.smtp = smtp;
    this.imap = imap;
    this.ledger?.append('mail.servers.start', { smtp: smtpAddr, imap: imapAddr }, 'operator');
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
      smtp: this.smtp ? { host: this.smtp.host, port: this.smtp.port } : null,
      imap: this.imap ? { host: this.imap.host, port: this.imap.port } : null,
    };
  }

  status() {
    return {
      running: this.running(),
      mailboxes: this.mailStore.listMailboxes(),
      capabilities: {
        smtp: new SmtpServer({ mailStore: this.mailStore }).capabilities(),
        imap: new ImapServer({ mailStore: this.mailStore }).capabilities(),
        lane: 'local mail hosting for hosted mailboxes only — plaintext loopback/LAN, no internet MX reception, no TLS in v1; the servers stop when the agency stops',
      },
    };
  }

  async shutdown() {
    await this.stop();
  }
}
