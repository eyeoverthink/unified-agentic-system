// Local certificate authority: real x509 certificates through the openssl substrate.
// openssl is detected honestly — absent means every operation refuses with the reason,
// exactly like the ffmpeg substrate in the media lanes. Certificates live in the home
// directory; the CA private key never leaves it. This is a SELF-SIGNED authority:
// clients must explicitly trust it — there is no public PKI path and none is pretended.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

export function opensslAvailable() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function openssl(args, { input = null } = {}) {
  return execFileSync('openssl', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    input,
    timeout: 30000,
  });
}

export class LocalCA {
  constructor({ home, store, ledger = null } = {}) {
    if (!store) throw new Error('LocalCA requires a store');
    this.home = home;
    this.store = store;
    this.ledger = ledger;
    this.dir = path.join(home, 'ca');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  caPaths() {
    return {
      key: path.join(this.dir, 'ca-key.pem'),
      cert: path.join(this.dir, 'ca-cert.pem'),
    };
  }

  exists() {
    const { key, cert } = this.caPaths();
    return fs.existsSync(key) && fs.existsSync(cert);
  }

  /** Create the CA: real RSA key + self-signed x509 root through openssl. Refuses to overwrite. */
  create({ commonName = 'Scott OS Local CA', days = 3650, actor = 'operator' } = {}) {
    if (!opensslAvailable()) throw new Error('openssl not found on PATH — the certificate substrate is absent; install openssl or use a machine that has it');
    if (this.exists()) throw new Error('CA already exists — refusing to overwrite a root key');
    const { key, cert } = this.caPaths();
    openssl(['genrsa', '-out', key, '3072']);
    openssl(['req', '-x509', '-new', '-nodes', '-key', key, '-sha256', '-days', String(days), '-out', cert, '-subj', `/CN=${commonName}`]);
    // prove the artifact parses before claiming success — openssl x509 -noout throws on garbage
    openssl(['x509', '-in', cert, '-noout', '-subject']);
    const info = this.inspect(cert);
    this.ledger?.append('ca.create', { commonName, fingerprint: info.fingerprint, days }, actor);
    return { cert, key, info };
  }

  /** Parse real certificate facts through openssl — never invented metadata. */
  inspect(certPath) {
    const text = openssl(['x509', '-in', certPath, '-noout', '-subject', '-issuer', '-dates', '-serial', '-fingerprint', '-sha256']).toString();
    const grab = (re) => (text.match(re)?.[1] || '').trim();
    return {
      subject: grab(/subject=(.+)/),
      issuer: grab(/issuer=(.+)/),
      notBefore: grab(/notBefore=(.+)/),
      notAfter: grab(/notAfter=(.+)/),
      serial: grab(/serial=([0-9A-Fa-f]+)/),
      fingerprint: grab(/sha256 Fingerprint=(.+)/i),
    };
  }

  /**
   * Issue a service certificate signed by this CA with SANs for the given hostnames/IPs.
   * Returns { key, cert, info } paths plus parsed facts. Honest scope: server certs only.
   */
  issue({ name, commonName, sans = ['localhost', '127.0.0.1'], days = 825, clientAuth = false, actor = 'operator' } = {}) {
    if (!this.exists()) throw new Error('no CA yet — create one first');
    name = String(name || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Error('cert name must be lowercase alphanumeric+dash, 1-40 chars');
    const svcDir = path.join(this.dir, name);
    if (fs.existsSync(svcDir)) throw new Error(`cert "${name}" already exists — refusing to overwrite key material`);
    fs.mkdirSync(svcDir, { recursive: true });
    const key = path.join(svcDir, 'key.pem');
    const csr = path.join(svcDir, 'req.csr');
    const cert = path.join(svcDir, 'cert.pem');
    const ext = path.join(svcDir, 'san.cnf');

    openssl(['genrsa', '-out', key, '2048']);
    openssl(['req', '-new', '-key', key, '-out', csr, '-subj', `/CN=${commonName || name}`]);
    // SANs are mandatory in practice: modern clients ignore CN. Build a real ext file.
    const altNames = sans.map((s, i) => (/^\d+\.\d+\.\d+\.\d+$/.test(s) ? `IP.${i + 1}=${s}` : `DNS.${i + 1}=${s}`)).join('\n');
    fs.writeFileSync(ext, `[v3_req]\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=${clientAuth ? 'serverAuth,clientAuth' : 'serverAuth'}\nsubjectAltName=@alt_names\n\n[alt_names]\n${altNames}\n`);
    const { cert: caCert, key: caKey } = this.caPaths();
    openssl(['x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', cert, '-days', String(days), '-sha256', '-extensions', 'v3_req', '-extfile', ext]);
    const info = this.inspect(cert);
    // cryptographic proof: verify the chain NOW, before claiming issuance
    try {
      openssl(['verify', '-CAfile', caCert, cert]);
    } catch (e) {
      throw new Error(`issued certificate does not verify against the CA — refusing to claim success: ${String(e.stderr || e.message).slice(0, 200)}`);
    }
    this.ledger?.append('ca.issue', { name, fingerprint: info.fingerprint, sans, days }, actor);
    return { name, key, cert, info };
  }

  list() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(this.dir, d.name, 'cert.pem')))
      .map((d) => {
        try { return { name: d.name, ...this.inspect(path.join(this.dir, d.name, 'cert.pem')) }; } catch { return { name: d.name, error: 'unparseable' }; }
      });
  }

  /** PEM contents for consumer wiring — reads real files, never cached copies. */
  pemBundle(name) {
    const svcDir = path.join(this.dir, name);
    return {
      key: fs.readFileSync(path.join(svcDir, 'key.pem'), 'utf8'),
      cert: fs.readFileSync(path.join(svcDir, 'cert.pem'), 'utf8'),
      ca: fs.readFileSync(this.caPaths().cert, 'utf8'),
    };
  }

  /** Random-free fingerprint helper for verification output. */
  static fingerprintFile(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
}
