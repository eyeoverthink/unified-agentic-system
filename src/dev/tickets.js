// Jira / Confluence Integration & Embedded "Trailhead Outfitters" Mock Server (Kwant dev_jira_sites parity).
import http from 'node:http';
import { newId, nowIso } from '../core/util.js';

export const TRAILHEAD_SEED_ISSUES = [
  {
    key: 'TRAIL-101',
    project: 'TRAIL',
    site: 'Trailhead Outfitters',
    summary: 'Fix gear checkout inventory race condition on multi-item pack orders',
    description: 'Customers ordering both tent and sleeping pad occasionally oversell stock in cart checkout.',
    status: 'To Do',
    priority: 'High',
    assignee: 'Backend',
    labels: ['checkout', 'inventory', 'bug'],
    acceptanceCriteria: ['Acquire row-level lock during checkout allocation', 'Return 409 when stock insufficient'],
  },
  {
    key: 'TRAIL-102',
    project: 'TRAIL',
    site: 'Trailhead Outfitters',
    summary: 'Add trail difficulty filter to seasonal catalog search',
    description: 'Allow hikers to filter boots and packs by easy, moderate, alpine difficulty tags.',
    status: 'In Progress',
    priority: 'Medium',
    assignee: 'Frontend',
    labels: ['search', 'catalog', 'feature'],
    acceptanceCriteria: ['Support ?difficulty=alpine query param', 'Render filter chips cleanly'],
  },
  {
    key: 'TRAIL-103',
    project: 'TRAIL',
    site: 'Trailhead Outfitters',
    summary: 'Generate weekly backcountry weather advisory digest email',
    description: 'Compile trailhead weather alerts into Confluence & email summary.',
    status: 'To Do',
    priority: 'Low',
    assignee: 'Assistant',
    labels: ['notifications', 'weather'],
    acceptanceCriteria: ['Schedule cron digest', 'Include unsubscribe link'],
  },
];

export const TRAILHEAD_SEED_PAGES = [
  {
    id: 'page-1',
    space: 'TRAIL',
    title: 'Trailhead Outfitters Architecture & Inventory Runbook',
    body: 'Inventory reservations expire after 15 minutes. Checkout service runs on port 8080.',
  },
];

export class TrailheadMockServer {
  constructor() {
    this.issues = structuredClone(TRAILHEAD_SEED_ISSUES);
    this.pages = structuredClone(TRAILHEAD_SEED_PAGES);
    this.comments = new Map();
    this.server = null;
    this.port = 0;
  }

  searchJql(jql = '') {
    const q = String(jql || '').toLowerCase();
    return this.issues.filter((iss) => {
      if (!q) return true;
      if (q.includes('status') && q.includes('to do')) return iss.status.toLowerCase() === 'to do';
      if (q.includes('project') && q.includes('trail')) return iss.project === 'TRAIL';
      return iss.key.toLowerCase().includes(q) || iss.summary.toLowerCase().includes(q) || iss.description.toLowerCase().includes(q);
    });
  }

  getIssue(key) {
    return this.issues.find((i) => i.key.toUpperCase() === String(key).toUpperCase()) || null;
  }

  addComment(key, body) {
    const iss = this.getIssue(key);
    if (!iss) return null;
    const list = this.comments.get(iss.key) || [];
    const entry = { id: newId('cmt'), body: String(body), created: nowIso() };
    list.push(entry);
    this.comments.set(iss.key, list);
    return entry;
  }

  async start(port = 0) {
    if (this.server) return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
    this.server = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const json = (code, data) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.method === 'GET' && u.pathname === '/rest/api/3/search') {
        const jql = u.searchParams.get('jql') || '';
        return json(200, { total: this.searchJql(jql).length, issues: this.searchJql(jql) });
      }
      const issMatch = u.pathname.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/i);
      if (req.method === 'GET' && issMatch) {
        const iss = this.getIssue(issMatch[1]);
        return iss ? json(200, iss) : json(404, { error: 'Issue not found' });
      }
      const cmtMatch = u.pathname.match(/^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/comment$/i);
      if (req.method === 'POST' && cmtMatch) {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const cmt = this.addComment(cmtMatch[1], payload.body || '');
        return cmt ? json(201, cmt) : json(404, { error: 'Issue not found' });
      }
      if (req.method === 'GET' && u.pathname === '/wiki/rest/api/content') {
        return json(200, { results: this.pages });
      }
      return json(404, { error: 'Not found' });
    });
    await new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
    this.port = 0;
  }
}

export class TicketsClient {
  constructor({ store = null, baseUrl = null, mockMode = true, mockServer = null, ledger = null } = {}) {
    this.store = store;
    this.baseUrl = baseUrl;
    this.mockMode = mockMode && !baseUrl;
    this.mockServer = mockServer || new TrailheadMockServer();
    this.ledger = ledger;
  }

  async searchJql(jql = '') {
    if (this.baseUrl) {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/rest/api/3/search?jql=${encodeURIComponent(jql)}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`Jira search HTTP ${res.status}`);
      const data = await res.json();
      return data.issues || [];
    }
    return this.mockServer.searchJql(jql);
  }

  async getTicket(key) {
    if (this.baseUrl) {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/rest/api/3/issue/${encodeURIComponent(key)}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`Jira ticket HTTP ${res.status}`);
      return res.json();
    }
    const iss = this.mockServer.getIssue(key);
    if (!iss) throw new Error(`Ticket not found: ${key}`);
    return iss;
  }

  async getConfluencePages() {
    if (this.baseUrl) {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, '')}/wiki/rest/api/content`, {
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`Confluence HTTP ${res.status}`);
      const data = await res.json();
      return data.results || [];
    }
    return this.mockServer.pages;
  }

  async draftBrief(keyOrTicket) {
    const ticket = typeof keyOrTicket === 'string' ? await this.getTicket(keyOrTicket) : keyOrTicket;
    const brief = {
      key: ticket.key,
      site: ticket.site || 'Trailhead Outfitters',
      title: ticket.summary,
      problem: ticket.description,
      priority: ticket.priority,
      labels: ticket.labels || [],
      acceptanceCriteria: ticket.acceptanceCriteria || [],
      plan: [
        `Inspect codebase modules related to ${(ticket.labels || ['core']).join(', ')}`,
        `Implement fix for ${ticket.key}: ${ticket.summary}`,
        'Add unit & integration tests verifying acceptance criteria',
        'Run prepush scanner and Fresh Eyes PR review before opening PR',
      ],
    };
    const id = newId('tkt');
    const updated = nowIso();
    this.store?.run(
      'INSERT INTO dev_tickets (id, site, external_key, title, brief_json, status, pr_url, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, brief.site, ticket.key, ticket.summary, JSON.stringify(brief), 'briefed', null, updated,
    );
    return { id, ...brief, updated };
  }

  async pickupTicket(key, { prUrl = null } = {}) {
    const brief = await this.draftBrief(key);
    const updated = nowIso();
    if (prUrl && this.store) {
      this.store.run("UPDATE dev_tickets SET status = 'in_review', pr_url = ?, updated = ? WHERE external_key = ?", prUrl, updated, key);
    }
    this.ledger?.append('dev.ticket.pickup', { key, prUrl }, 'dev');
    return { ...brief, status: prUrl ? 'in_review' : 'briefed', prUrl };
  }
}
