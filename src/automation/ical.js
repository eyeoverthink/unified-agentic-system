// RFC 5545 VCALENDAR / VEVENT generator for /routines/:token.ics
import crypto from 'node:crypto';
import { nextCronRun, parseCronSpec } from './scheduler.js';

function formatIcalUtc(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function escapeIcalText(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function foldLine(line) {
  const out = [];
  let s = String(line);
  while (s.length > 73) {
    out.push(s.slice(0, 73));
    s = ' ' + s.slice(73);
  }
  out.push(s);
  return out.join('\r\n');
}

export function createFeedToken(secret, scope = 'routines') {
  return crypto.createHmac('sha256', String(secret || 'uas-ical')).update(String(scope)).digest('hex').slice(0, 32);
}

export function verifyFeedToken(token, secret, scope = 'routines') {
  const expected = createFeedToken(secret, scope);
  const a = Buffer.from(String(token || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function generateIcalFeed(routines = [], { prodId = '-//Unified Agentic System//Routines//EN', calName = 'UAS Scheduled Routines', now = new Date(), includeDisabled = false } = {}) {
  const dtStamp = formatIcalUtc(now);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${prodId}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcalText(calName)}`,
  ];

  for (const r of routines) {
    if (!includeDisabled && !r.enabled) continue;
    let start = r.next_run ? new Date(r.next_run) : null;
    if (!start || Number.isNaN(start.getTime())) {
      try {
        const parsed = parseCronSpec(r.cron, r.tz || 'UTC');
        start = nextCronRun(parsed, now, parsed.tz);
      } catch {
        start = new Date(now);
      }
    }
    const uid = `${r.id}@uas.local`;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART:${formatIcalUtc(start)}`,
      'DURATION:PT15M',
      `SUMMARY:${escapeIcalText(r.name)}`,
      `DESCRIPTION:${escapeIcalText(`Agent: ${r.agent_id || 'lumen'}\nSchedule: CRON_TZ=${r.tz || 'UTC'} ${r.cron}\nPrompt: ${r.prompt || ''}`)}`,
      `STATUS:${r.enabled ? 'CONFIRMED' : 'TENTATIVE'}`,
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}
