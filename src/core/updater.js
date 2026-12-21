// Clean-room Update Checker & Stager (supports offline local manifests and loopback HTTP feeds).
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, sha256 } from './util.js';

function parseSemver(v) {
  const m = String(v || '0.0.0').replace(/^v/, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export class Updater {
  constructor({ cfg = {}, currentVersion = '1.0.0', store = null, ledger = null } = {}) {
    this.cfg = cfg;
    this.currentVersion = currentVersion;
    this.store = store;
    this.ledger = ledger;
    this.stageDir = path.join(cfg.home || path.join(process.cwd(), 'data'), 'updates');
    fs.mkdirSync(this.stageDir, { recursive: true });
  }

  async checkForUpdates({ manifest = null, feedUrl = null, channel = 'stable' } = {}) {
    let feed = manifest;
    if (!feed && feedUrl) {
      const res = await fetch(feedUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`Update feed returned HTTP ${res.status}`);
      feed = await res.json();
    }
    if (!feed) {
      return {
        currentVersion: this.currentVersion,
        latestVersion: this.currentVersion,
        updateAvailable: false,
        channel,
        checkedAt: nowIso(),
      };
    }
    const release = feed.channels?.[channel] || feed;
    const latestVersion = release.version || this.currentVersion;
    const updateAvailable = compareVersions(latestVersion, this.currentVersion) > 0;
    const result = {
      currentVersion: this.currentVersion,
      latestVersion,
      updateAvailable,
      channel,
      sha256: release.sha256 || null,
      url: release.url || null,
      notes: release.notes || '',
      checkedAt: nowIso(),
    };
    this.store?.kvSet('updater:lastCheck', result);
    return result;
  }

  stageUpdate({ version, content, expectedSha256 = null }) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const actualSha = sha256(buf);
    if (expectedSha256 && actualSha !== expectedSha256) {
      throw new Error(`Update integrity mismatch: expected ${expectedSha256}, got ${actualSha}`);
    }
    const safeVer = String(version || '0.0.0').replace(/[^a-zA-Z0-9._-]/g, '_');
    const file = path.join(this.stageDir, `uas-${safeVer}.bundle`);
    fs.writeFileSync(file, buf);
    const meta = { version: safeVer, file, sha256: actualSha, bytes: buf.length, stagedAt: nowIso() };
    fs.writeFileSync(`${file}.json`, JSON.stringify(meta, null, 2));
    this.ledger?.append('updater.stage', { version: safeVer, sha256: actualSha }, 'system');
    return meta;
  }

  verifyStagedUpdate(file, expectedSha256) {
    if (!fs.existsSync(file)) return { ok: false, reason: 'staged file missing' };
    const actual = sha256(fs.readFileSync(file));
    return { ok: actual === expectedSha256, actual, expected: expectedSha256 };
  }

  listStaged() {
    if (!fs.existsSync(this.stageDir)) return [];
    return fs.readdirSync(this.stageDir)
      .filter((f) => f.endsWith('.bundle.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(this.stageDir, f), 'utf8')));
  }

  status() {
    return {
      currentVersion: this.currentVersion,
      stageDir: this.stageDir,
      staged: this.listStaged(),
      lastCheck: this.store?.kvGet('updater:lastCheck') || null,
    };
  }
}
