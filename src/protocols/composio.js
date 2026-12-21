// Composio Popular SaaS Tool Catalog & MCP/Loopback Adapter (composio_popular.json parity).
import http from 'node:http';
import { newId, nowIso } from '../core/util.js';

export const COMPOSIO_POPULAR = Object.freeze([
  { slug: 'gmail', name: 'Gmail', category: 'email', actions: ['GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL', 'GMAIL_CREATE_DRAFT'] },
  { slug: 'googlecalendar', name: 'Google Calendar', category: 'calendar', actions: ['GOOGLECALENDAR_LIST_EVENTS', 'GOOGLECALENDAR_CREATE_EVENT'] },
  { slug: 'googledrive', name: 'Google Drive', category: 'storage', actions: ['GOOGLEDRIVE_FIND_FILE', 'GOOGLEDRIVE_GET_FILE'] },
  { slug: 'slack', name: 'Slack', category: 'messaging', actions: ['SLACK_SEND_MESSAGE', 'SLACK_LIST_CHANNELS'] },
  { slug: 'github', name: 'GitHub', category: 'devtools', actions: ['GITHUB_LIST_ISSUES', 'GITHUB_CREATE_PULL_REQUEST', 'GITHUB_GET_REPO'] },
  { slug: 'jira', name: 'Jira', category: 'project-management', actions: ['JIRA_SEARCH_ISSUES', 'JIRA_CREATE_ISSUE'] },
  { slug: 'linear', name: 'Linear', category: 'project-management', actions: ['LINEAR_LIST_ISSUES', 'LINEAR_CREATE_ISSUE'] },
  { slug: 'notion', name: 'Notion', category: 'knowledge', actions: ['NOTION_SEARCH_PAGES', 'NOTION_CREATE_PAGE'] },
  { slug: 'hubspot', name: 'HubSpot', category: 'crm', actions: ['HUBSPOT_LIST_CONTACTS', 'HUBSPOT_CREATE_DEAL'] },
  { slug: 'salesforce', name: 'Salesforce', category: 'crm', actions: ['SALESFORCE_QUERY_RECORDS', 'SALESFORCE_UPDATE_LEAD'] },
  { slug: 'stripe', name: 'Stripe', category: 'payments', actions: ['STRIPE_LIST_CUSTOMERS', 'STRIPE_LIST_CHARGES'] },
  { slug: 'airtable', name: 'Airtable', category: 'database', actions: ['AIRTABLE_LIST_RECORDS', 'AIRTABLE_CREATE_RECORD'] },
  { slug: 'figma', name: 'Figma', category: 'design', actions: ['FIGMA_GET_FILE', 'FIGMA_GET_COMMENTS'] },
  { slug: 'supabase', name: 'Supabase', category: 'database', actions: ['SUPABASE_RUN_QUERY', 'SUPABASE_LIST_TABLES'] },
  { slug: 'zendesk', name: 'Zendesk', category: 'support', actions: ['ZENDESK_LIST_TICKETS', 'ZENDESK_REPLY_TICKET'] },
  { slug: 'twilio', name: 'Twilio', category: 'messaging', actions: ['TWILIO_SEND_SMS', 'TWILIO_LIST_MESSAGES'] },
]);

export class ComposioClient {
  constructor({ apiKey = '', baseUrl = null, mockMode = true, ledger = null } = {}) {
    this.apiKey = apiKey || process.env.COMPOSIO_API_KEY || '';
    this.baseUrl = baseUrl || (mockMode ? null : 'https://backend.composio.dev/v3/mcp/');
    this.mockMode = mockMode && !baseUrl;
    this.ledger = ledger;
    this.mockServer = null;
    this.mockPort = 0;
    this.executions = [];
  }

  listConnectors({ category = null } = {}) {
    if (!category) return [...COMPOSIO_POPULAR];
    return COMPOSIO_POPULAR.filter((c) => c.category === category);
  }

  searchActions(query = '') {
    const q = String(query || '').toLowerCase();
    const matches = [];
    for (const conn of COMPOSIO_POPULAR) {
      for (const act of conn.actions) {
        if (!q || conn.slug.includes(q) || conn.name.toLowerCase().includes(q) || act.toLowerCase().includes(q)) {
          matches.push({ connector: conn.slug, name: conn.name, action: act });
        }
      }
    }
    return matches;
  }

  async startMockServer(port = 0) {
    if (this.mockServer) return { port: this.mockPort, baseUrl: `http://127.0.0.1:${this.mockPort}` };
    this.mockServer = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const json = (code, data) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.method === 'GET' && u.pathname === '/v3/mcp/connectors') {
        return json(200, { connectors: COMPOSIO_POPULAR });
      }
      if (req.method === 'POST' && u.pathname === '/v3/mcp/execute') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const result = {
          id: newId('cmp'),
          action: body.action,
          params: body.params || {},
          status: 'executed',
          mode: 'loopback-mock',
          ts: nowIso(),
        };
        this.executions.push(result);
        return json(200, result);
      }
      return json(404, { error: 'Not found' });
    });
    await new Promise((resolve) => this.mockServer.listen(port, '127.0.0.1', resolve));
    this.mockPort = this.mockServer.address().port;
    this.baseUrl = `http://127.0.0.1:${this.mockPort}/v3/mcp/`;
    return { port: this.mockPort, baseUrl: this.baseUrl };
  }

  async closeMockServer() {
    if (!this.mockServer) return;
    await new Promise((resolve) => this.mockServer.close(resolve));
    this.mockServer = null;
    this.mockPort = 0;
  }

  async executeAction(action, params = {}) {
    const known = this.searchActions(action).find((a) => a.action === action);
    if (!known) throw new Error(`Unknown Composio action: ${action}`);
    if (this.baseUrl) {
      const endpoint = this.baseUrl.replace(/\/$/, '') + '/execute';
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
        },
        body: JSON.stringify({ action, params }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Composio HTTP ${res.status}`);
      const data = await res.json();
      this.ledger?.append('composio.execute', { action, connector: known.connector }, 'composio');
      return data;
    }
    const result = {
      id: newId('cmp'),
      connector: known.connector,
      action,
      params,
      status: 'executed',
      mode: 'in-process-mock',
      ts: nowIso(),
    };
    this.executions.push(result);
    this.ledger?.append('composio.execute', { action, connector: known.connector }, 'composio');
    return result;
  }
}
