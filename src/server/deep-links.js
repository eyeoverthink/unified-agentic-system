// Deep-link URI parser & dispatcher supporting uas://, devin://, and openbot:// schemes.
// Handles: invite, plugin, agent-template, marketplace, email, mcp-auth, slack-workspace,
// discord-guild, near-signature, session, mission, pocket, settings.
import { errorMessage } from '../core/util.js';

const SUPPORTED_SCHEMES = new Set(['uas:', 'devin:', 'openbot:']);

export function parseDeepLink(rawUri) {
  const s = String(rawUri || '').trim();
  if (!s) throw new Error('deep link URI is empty');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Invalid deep link URI: ${s}`);
  }
  if (!SUPPORTED_SCHEMES.has(u.protocol)) {
    throw new Error(`Unsupported URI scheme "${u.protocol}" (expected uas://, devin://, or openbot://)`);
  }
  const scheme = u.protocol.slice(0, -1);
  const action = u.hostname || u.pathname.replace(/^\/+/, '').split('/')[0] || 'open';
  const pathParts = u.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
  const params = Object.fromEntries(u.searchParams.entries());
  return {
    scheme,
    action,
    pathParts,
    params,
    raw: s,
  };
}

export async function dispatchDeepLink(agency, rawUri) {
  const parsed = parseDeepLink(rawUri);
  const { scheme, action, pathParts, params } = parsed;
  agency.ledger?.append('deep_link.dispatch', { scheme, action, pathParts }, 'deep-link');
  agency.bus?.publish('deep_link.dispatch', parsed);

  try {
    switch (action) {
      case 'mission': {
        const goal = params.goal || pathParts.join(' ');
        if (!goal) return { ok: true, action, route: '/missions', parsed };
        const m = agency.missions.create(goal, { mode: params.mode || 'standard', privacy: params.privacy || 'normal' });
        return { ok: true, action, missionId: m.id, route: `/missions/${m.id}`, parsed };
      }
      case 'session': {
        const id = pathParts[0] || params.id || null;
        return { ok: true, action, sessionId: id, route: id ? `/sessions/${id}` : '/sessions', parsed };
      }
      case 'pocket': {
        const code = pathParts[0] || params.code;
        const app = code ? agency.pocket.getApp(code) : null;
        return { ok: true, action, code, exists: Boolean(app), route: code ? `/pocket/${code}` : '/pocket', parsed };
      }
      case 'invite': {
        const code = pathParts[0] || params.code || params.token || '';
        return { ok: true, action, inviteCode: code, route: '/team', parsed };
      }
      case 'plugin':
      case 'marketplace': {
        const slug = pathParts[0] || params.slug || params.id || '';
        return { ok: true, action, slug, route: `/plugins/${slug}`, parsed };
      }
      case 'agent-template': {
        const template = pathParts[0] || params.id || '';
        return { ok: true, action, template, route: `/agents?template=${encodeURIComponent(template)}`, parsed };
      }
      case 'mcp-auth': {
        if (params.state && params.code && agency.oauthRelay) {
          const tok = await agency.oauthRelay.handleCallback({ state: params.state, code: params.code });
          return { ok: true, action, serverName: tok.serverName, route: '/mcp', parsed };
        }
        return { ok: true, action, route: '/mcp', parsed };
      }
      case 'email': {
        return { ok: true, action, mailbox: params.mailbox || pathParts[0] || null, route: '/crm-mail', parsed };
      }
      case 'slack-workspace':
      case 'discord-guild': {
        return { ok: true, action, target: pathParts[0] || params.id || null, route: '/channels', parsed };
      }
      case 'near-signature': {
        const intentId = params.intentId || pathParts[0] || null;
        return { ok: true, action, intentId, route: '/sites', parsed };
      }
      default:
        return { ok: true, action, route: '/', parsed };
    }
  } catch (e) {
    return { ok: false, action, error: errorMessage(e), parsed };
  }
}
