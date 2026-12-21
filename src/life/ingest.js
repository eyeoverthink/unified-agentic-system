// Zero-dep Life ingest parsers: .ics VEVENT, .vcf vCard, and email/document text moment extractor.
import { newId, nowIso } from '../core/util.js';

function unfoldLines(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]/g, '');
}

function unescapeIcs(s) {
  return String(s || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

export function parseIcsDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // 20260510T143000Z or 20260510T143000
  const m = s.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) {
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  const [, y, mo, d, hh = '00', mm = '00', ss = '00', z] = m;
  if (z === 'Z' || !m[4]) return new Date(Date.UTC(+y, +mo - 1, +d, +hh, +mm, +ss)).toISOString();
  return new Date(+y, +mo - 1, +d, +hh, +mm, +ss).toISOString();
}

/** Parse RFC 5545 .ics calendar events into structured moment candidates. */
export function parseIcs(icsText, source = 'ics') {
  const lines = unfoldLines(icsText).split('\n');
  const moments = [];
  let cur = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.toUpperCase() === 'BEGIN:VEVENT') {
      cur = { meta: {} };
      continue;
    }
    if (trimmed.toUpperCase() === 'END:VEVENT') {
      if (cur) {
        moments.push({
          kind: 'event',
          title: cur.summary || 'Calendar Event',
          at_ts: cur.dtstart || nowIso(),
          location: cur.location || null,
          source,
          meta: {
            uid: cur.uid || null,
            dtend: cur.dtend || null,
            description: cur.description || null,
            status: cur.status || null,
            ...cur.meta,
          },
        });
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const keyPart = trimmed.slice(0, colon);
    const valPart = trimmed.slice(colon + 1);
    const propName = keyPart.split(';')[0].toUpperCase();

    if (propName === 'UID') cur.uid = valPart.trim();
    else if (propName === 'SUMMARY') cur.summary = unescapeIcs(valPart);
    else if (propName === 'LOCATION') cur.location = unescapeIcs(valPart);
    else if (propName === 'DESCRIPTION') cur.description = unescapeIcs(valPart);
    else if (propName === 'STATUS') cur.status = valPart.trim().toLowerCase();
    else if (propName === 'DTSTART') cur.dtstart = parseIcsDate(valPart);
    else if (propName === 'DTEND') cur.dtend = parseIcsDate(valPart);
    else cur.meta[propName.toLowerCase()] = unescapeIcs(valPart);
  }
  return moments;
}

/** Parse RFC 6350/2426 .vcf vCards into structured contact/birthday moments. */
export function parseVcf(vcfText, source = 'vcf') {
  const lines = unfoldLines(vcfText).split('\n');
  const moments = [];
  let cur = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.toUpperCase() === 'BEGIN:VCARD') {
      cur = { emails: [], phones: [], addresses: [], meta: {} };
      continue;
    }
    if (trimmed.toUpperCase() === 'END:VCARD') {
      if (cur) {
        const name = cur.fn || cur.n || 'Contact';
        moments.push({
          kind: 'contact',
          title: name,
          at_ts: cur.bday || null,
          location: cur.addresses[0] || null,
          source,
          meta: {
            emails: cur.emails,
            phones: cur.phones,
            org: cur.org || null,
            note: cur.note || null,
            bday: cur.bday || null,
            addresses: cur.addresses,
          },
        });
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const propName = trimmed.slice(0, colon).split(';')[0].toUpperCase();
    const val = trimmed.slice(colon + 1).trim();

    if (propName === 'FN') cur.fn = val;
    else if (propName === 'N') cur.n = val.split(';').filter(Boolean).reverse().join(' ').trim();
    else if (propName === 'EMAIL') cur.emails.push(val);
    else if (propName === 'TEL') cur.phones.push(val);
    else if (propName === 'ORG') cur.org = val.replace(/;/g, ' ').trim();
    else if (propName === 'ADR') cur.addresses.push(val.split(';').filter(Boolean).join(', '));
    else if (propName === 'BDAY') cur.bday = parseIcsDate(val) || val;
    else if (propName === 'NOTE') cur.note = val;
  }
  return moments;
}

/** Extract moment candidates from unstructured email/document text. */
export function extractMomentsFromText(text, source = 'text') {
  const s = String(text || '');
  const moments = [];
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const isoDateRe = /\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\b/;
  const monthDateRe = /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s+(?:at\s+)?\d{1,2}:\d{2}\s*(?:AM|PM)?)?)\b/i;
  const kindRe = /\b(flight|meeting|appointment|dinner|lunch|deadline|reminder|bill|due|interview|trip|conference|call)\b/i;
  const locRe = /\b(?:at|in|location:?)\s+([A-Z][A-Za-z0-9 ,.-]{2,40})/;

  for (const line of lines) {
    const mIso = line.match(isoDateRe);
    const mMonth = line.match(monthDateRe);
    const dateRaw = mIso?.[1] || mMonth?.[1] || null;
    const km = line.match(kindRe);
    if (!dateRaw && !km) continue;

    let atTs = null;
    if (dateRaw) {
      const cleaned = dateRaw.replace(/\s+at\s+/i, ' ');
      const parsed = Date.parse(cleaned);
      if (Number.isFinite(parsed)) atTs = new Date(parsed).toISOString();
    }
    const lm = line.match(locRe);
    const kind = km ? (km[1].toLowerCase() === 'deadline' || km[1].toLowerCase() === 'due' ? 'deadline' : 'event') : 'reminder';
    moments.push({
      id: newId('lm_cand'),
      kind,
      title: line.slice(0, 140),
      at_ts: atTs,
      location: lm?.[1]?.trim() || null,
      source,
      meta: { extractedFrom: 'text' },
    });
  }
  return moments;
}

export function autoIngest({ format = 'auto', content = '', source = 'ingest' }) {
  const raw = String(content || '');
  const fmt = String(format || 'auto').toLowerCase();
  if (fmt === 'ics' || (fmt === 'auto' && /BEGIN:VCALENDAR|BEGIN:VEVENT/i.test(raw))) {
    return { format: 'ics', moments: parseIcs(raw, source) };
  }
  if (fmt === 'vcf' || (fmt === 'auto' && /BEGIN:VCARD/i.test(raw))) {
    return { format: 'vcf', moments: parseVcf(raw, source) };
  }
  return { format: 'text', moments: extractMomentsFromText(raw, source) };
}
