// Tailscale discovery for the Model Command Center.
// Uses the operator-installed tailscale CLI without shell interpolation. Runtime peer data is
// shown to the operator but is never written into repository fixtures, docs, or tests.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { errorMessage } from '../core/util.js';

const execFileAsync = promisify(execFile);

function nodeSummary(node) {
  if (!node || typeof node !== 'object') return null;
  return {
    id: node.ID || null,
    hostname: node.HostName || null,
    dnsName: String(node.DNSName || '').replace(/\.$/, '') || null,
    os: node.OS || null,
    ips: Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs.filter((ip) => typeof ip === 'string') : [],
    online: Boolean(node.Online),
    active: Boolean(node.Active),
    exitNode: Boolean(node.ExitNode),
    exitNodeOption: Boolean(node.ExitNodeOption),
    tags: Array.isArray(node.Tags) ? node.Tags.slice(0, 12) : [],
    lastSeen: node.LastSeen && !String(node.LastSeen).startsWith('0001-') ? node.LastSeen : null,
  };
}

/** Parse `tailscale status --json` into the small operator-facing shape the dashboard needs. */
export function parseTailscaleStatus(payload) {
  const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
  if (!data || typeof data !== 'object') throw new Error('tailscale status payload is not an object');
  const peers = Object.values(data.Peer || {}).map(nodeSummary).filter(Boolean);
  peers.sort((a, b) => Number(b.online) - Number(a.online) || String(a.hostname || '').localeCompare(String(b.hostname || '')));
  return {
    available: true,
    backendState: data.BackendState || 'unknown',
    version: data.Version || data.ClientVersion?.RunningVersion || null,
    magicDNSSuffix: data.MagicDNSSuffix || null,
    tailnet: data.CurrentTailnet?.Name || null,
    health: Array.isArray(data.Health) ? data.Health.slice(0, 8) : [],
    self: nodeSummary(data.Self),
    peers,
  };
}

export class TailscaleClient {
  constructor({ execFileImpl = null } = {}) {
    this.execFileImpl = execFileImpl;
  }

  async #exec(args, timeoutMs = 5000) {
    if (this.execFileImpl) return this.execFileImpl(args, { timeoutMs });
    const { stdout } = await execFileAsync('tailscale', args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return stdout;
  }

  async status({ timeoutMs = 5000 } = {}) {
    try {
      const stdout = await this.#exec(['status', '--json'], timeoutMs);
      return parseTailscaleStatus(stdout);
    } catch (err) {
      return {
        available: false,
        backendState: 'unavailable',
        error: errorMessage(err),
        self: null,
        peers: [],
        boundary: 'tailscale CLI is absent, not signed in, or the tailnet daemon is unreachable',
      };
    }
  }

  async ip4({ timeoutMs = 4000 } = {}) {
    try {
      const stdout = await this.#exec(['ip', '-4'], timeoutMs);
      const ip = String(stdout).trim().split(/\s+/)[0];
      return /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])(\.\d{1,3}){2}$/.test(ip) ? ip : null;
    } catch {
      return null;
    }
  }
}
