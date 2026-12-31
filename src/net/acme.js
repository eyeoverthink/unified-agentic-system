// ACME client for Let's Encrypt — real publicly trusted certificates.
//
// Honest boundary: this implements the ACME HTTP-01 challenge flow using
// node:https and node:crypto. It does NOT use any npm dependency. The owner
// must have a real domain pointing at this machine's public IP, and port 80
// must be reachable for challenge validation. Without both, certificate
// issuance will fail honestly — no pretend success.
//
// Flow: createAccount → requestCert(domain) → serve challenge on /.well-known/acme-challenge/ →
// finalize → download cert chain. Certificates are stored alongside the local CA certs.
import https from 'node:https';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LE_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';
const LE_STAGING_DIRECTORY = 'https://acme-staging-v02.api.letsencrypt.org/directory';
const KEY_SIZE = 2048; // RSA key bits for account and domain keys

function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

function jsonFetch(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/jose+json', ...opts.headers },
    };
    const req = https.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(body); } catch { json = body; }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          nonce: res.headers['replay-nonce'] || null,
          body: json,
        });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function jwkThumbprint(jwk) {
  const ordered = JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n });
  return base64url(sha256(ordered));
}

function rsaSign(payload, privateKeyPem) {
  const sign = crypto.createSign('SHA256');
  sign.update(payload);
  return sign.sign({ key: privateKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING });
}

export class AcmeClient {
  constructor({ home, store, ledger = null, bus = null, staging = false } = {}) {
    if (!store) throw new Error('AcmeClient requires a store');
    this.home = home;
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.directoryUrl = staging ? LE_STAGING_DIRECTORY : LE_DIRECTORY;
    this.staging = staging;
    this.dir = path.join(home, 'acme');
    fs.mkdirSync(this.dir, { recursive: true });
    this.directory = null;
    this.accountUrl = null;
    this.accountKey = null;
    this.nonce = null;
    this.pendingChallenges = new Map(); // token -> keyAuthorization
  }

  async #fetchDirectory() {
    if (this.directory) return this.directory;
    const res = await jsonFetch(this.directoryUrl);
    this.directory = res.body;
    return this.directory;
  }

  async #newNonce() {
    const dir = await this.#fetchDirectory();
    const res = await jsonFetch(dir.newNonce, { method: 'HEAD' });
    this.nonce = res.nonce;
    return this.nonce;
  }

  #loadAccountKey() {
    const keyPath = path.join(this.dir, 'account-key.pem');
    if (fs.existsSync(keyPath)) {
      this.accountKey = fs.readFileSync(keyPath, 'utf8');
      return true;
    }
    return false;
  }

  #generateKey() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: KEY_SIZE,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    return { privateKey, publicKey };
  }

  #accountJwk() {
    const keyObj = crypto.createPublicKey(crypto.createPrivateKey(this.accountKey));
    const exported = keyObj.export({ format: 'jwk' });
    return { kty: 'RSA', n: exported.n, e: exported.e };
  }

  async #signedRequest(url, payload, useJwk = false) {
    if (!this.nonce) await this.#newNonce();
    const jwk = this.#accountJwk();
    const protectedHeader = {
      alg: 'RS256',
      nonce: this.nonce,
      url,
    };
    if (useJwk) {
      protectedHeader.jwk = jwk;
    } else {
      protectedHeader.kid = this.accountUrl;
    }
    const protectedB64 = base64url(JSON.stringify(protectedHeader));
    const payloadB64 = payload === '' ? '' : base64url(JSON.stringify(payload));
    const sigInput = `${protectedB64}.${payloadB64}`;
    const sig = base64url(rsaSign(sigInput, this.accountKey));
    const body = JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: sig });
    const res = await jsonFetch(url, { method: 'POST', body });
    if (res.nonce) this.nonce = res.nonce;
    return res;
  }

  /** Create or find an ACME account. Email is optional but recommended for expiry notices. */
  async createAccount({ email = null, actor = 'operator' } = {}) {
    await this.#fetchDirectory();
    if (!this.#loadAccountKey()) {
      const { privateKey } = this.#generateKey();
      this.accountKey = privateKey;
      fs.writeFileSync(path.join(this.dir, 'account-key.pem'), privateKey, { mode: 0o600 });
    }
    const urlPath = path.join(this.dir, 'account-url.txt');
    if (fs.existsSync(urlPath)) {
      this.accountUrl = fs.readFileSync(urlPath, 'utf8').trim();
      return { accountUrl: this.accountUrl, existing: true };
    }
    const payload = { termsOfServiceAgreed: true };
    if (email) payload.contact = [`mailto:${email}`];
    const res = await this.#signedRequest(this.directory.newAccount, payload, true);
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`ACME account creation failed (${res.status}): ${JSON.stringify(res.body)}`);
    }
    this.accountUrl = res.headers.location;
    fs.writeFileSync(urlPath, this.accountUrl);
    this.ledger?.append('acme.account_created', { accountUrl: this.accountUrl, staging: this.staging }, actor);
    return { accountUrl: this.accountUrl, existing: false };
  }

  /**
   * Request a certificate for a domain via HTTP-01 challenge.
   * Returns { certPath, keyPath, chainPath, domain, expires }.
   * The caller MUST serve pendingChallenges via HTTP on port 80 at
   * /.well-known/acme-challenge/<token> before calling this.
   */
  async requestCert({ domain, actor = 'operator' } = {}) {
    if (!domain) throw new Error('domain required');
    if (!this.accountUrl) throw new Error('call createAccount first');
    const dir = await this.#fetchDirectory();

    // 1. Create order
    const orderRes = await this.#signedRequest(dir.newOrder, {
      identifiers: [{ type: 'dns', value: domain }],
    });
    if (orderRes.status !== 201) {
      throw new Error(`ACME order failed (${orderRes.status}): ${JSON.stringify(orderRes.body)}`);
    }
    const order = orderRes.body;
    const orderUrl = orderRes.headers.location;

    // 2. Get authorization
    const authzUrl = order.authorizations[0];
    const authzRes = await this.#signedRequest(authzUrl, '');
    const authz = authzRes.body;
    const httpChallenge = authz.challenges.find((c) => c.type === 'http-01');
    if (!httpChallenge) throw new Error('no HTTP-01 challenge offered — this ACME flow only supports HTTP-01');

    // 3. Prepare challenge response
    const jwk = this.#accountJwk();
    const thumbprint = jwkThumbprint(jwk);
    const keyAuth = `${httpChallenge.token}.${thumbprint}`;
    this.pendingChallenges.set(httpChallenge.token, keyAuth);
    this.bus?.publish('acme.challenge_ready', { domain, token: httpChallenge.token });

    // 4. Tell ACME server we're ready
    const challengeRes = await this.#signedRequest(httpChallenge.url, {});
    if (challengeRes.status !== 200) {
      this.pendingChallenges.delete(httpChallenge.token);
      throw new Error(`challenge response failed (${challengeRes.status}): ${JSON.stringify(challengeRes.body)}`);
    }

    // 5. Poll for validation
    let valid = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const poll = await this.#signedRequest(authzUrl, '');
      if (poll.body.status === 'valid') { valid = true; break; }
      if (poll.body.status === 'invalid') {
        this.pendingChallenges.delete(httpChallenge.token);
        throw new Error(`challenge validation failed: ${JSON.stringify(poll.body)}`);
      }
    }
    this.pendingChallenges.delete(httpChallenge.token);
    if (!valid) throw new Error('challenge validation timed out after 60 seconds');

    // 6. Generate domain key and CSR
    const { privateKey: domainKey } = this.#generateKey();
    const domainDir = path.join(this.dir, domain);
    fs.mkdirSync(domainDir, { recursive: true });
    const keyPath = path.join(domainDir, 'key.pem');
    fs.writeFileSync(keyPath, domainKey, { mode: 0o600 });

    // Build CSR using node:crypto
    const csrDer = this.#buildCsr(domain, domainKey);

    // 7. Finalize order
    const finalizeRes = await this.#signedRequest(order.finalize, {
      csr: base64url(csrDer),
    });
    if (finalizeRes.status !== 200) {
      throw new Error(`order finalize failed (${finalizeRes.status}): ${JSON.stringify(finalizeRes.body)}`);
    }

    // 8. Poll for certificate
    let certUrl = finalizeRes.body.certificate;
    if (!certUrl) {
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const poll = await this.#signedRequest(orderUrl, '');
        if (poll.body.status === 'valid' && poll.body.certificate) {
          certUrl = poll.body.certificate;
          break;
        }
      }
    }
    if (!certUrl) throw new Error('certificate URL never appeared — finalize timed out');

    // 9. Download certificate chain
    const certRes = await this.#signedRequest(certUrl, '');
    const certChain = typeof certRes.body === 'string' ? certRes.body : JSON.stringify(certRes.body);
    const certPath = path.join(domainDir, 'cert.pem');
    const chainPath = path.join(domainDir, 'chain.pem');
    fs.writeFileSync(certPath, certChain);
    fs.writeFileSync(chainPath, certChain);

    this.ledger?.append('acme.cert_issued', { domain, staging: this.staging }, actor);
    this.bus?.publish('acme.cert_issued', { domain });

    return { certPath, keyPath, chainPath, domain };
  }

  /** Build a DER-encoded PKCS#10 CSR for a single domain using openssl. */
  #buildCsr(domain, privateKeyPem) {
    const tmpKey = path.join(this.dir, '.tmp-csr-key.pem');
    fs.writeFileSync(tmpKey, privateKeyPem, { mode: 0o600 });
    try {
      return execFileSync('openssl', [
        'req', '-new', '-key', tmpKey, '-outform', 'DER',
        '-subj', `/CN=${domain}`,
        '-addext', `subjectAltName=DNS:${domain}`,
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
    } finally {
      try { fs.unlinkSync(tmpKey); } catch {}
    }
  }

  /** Handle an HTTP-01 challenge request. Returns the key authorization or null. */
  handleChallenge(token) {
    return this.pendingChallenges.get(token) || null;
  }

  /** List issued certificates. */
  list() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(this.dir, d.name, 'cert.pem')))
      .filter((d) => d.name !== '.' && d.name !== '..')
      .map((d) => ({ domain: d.name, certPath: path.join(this.dir, d.name, 'cert.pem') }));
  }

  /** Get PEM bundle for a domain. */
  pemBundle(domain) {
    const domainDir = path.join(this.dir, domain);
    return {
      key: fs.readFileSync(path.join(domainDir, 'key.pem'), 'utf8'),
      cert: fs.readFileSync(path.join(domainDir, 'cert.pem'), 'utf8'),
    };
  }

  capabilities() {
    return {
      protocol: 'ACME v2 (RFC 8555)',
      challenge: 'HTTP-01 only — port 80 must be reachable from the internet',
      provider: this.staging ? 'Let\'s Encrypt Staging' : 'Let\'s Encrypt Production',
      honesty: 'requires real DNS pointing at this machine, real port 80 access, and owner approval. No wildcard certs (needs DNS-01). No pretend success — if the challenge fails, the cert is not issued.',
    };
  }
}
