/**
 * A tiny rule-based stand-in for the LLM's question parser, used by the mock client when a
 * question is not one of the test fixtures. It lets the demo and local runs answer ordinary
 * questions ("How much did I send to Rahul this month?") with no API key and no network.
 * It produces the same JSON shape a real model must, and goes through the same validation.
 */
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const STOP = new Set(['last', 'this', 'in', 'on', 'between', 'during', 'since', 'from', 'to', 'me', 'my', 'today', 'yesterday', 'the', 'past', 'week', 'month', 'year', ...MONTHS]);

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d));

function range(q: string, today: string): { from: string; to: string } {
  const t = new Date(`${today}T00:00:00Z`);
  const y = t.getUTCFullYear();
  const m = t.getUTCMonth();
  if (/\blast month\b/.test(q)) return { from: iso(utc(y, m - 1, 1)), to: iso(utc(y, m, 0)) };
  if (/\bthis month\b/.test(q)) return { from: iso(utc(y, m, 1)), to: today };
  if (/\btoday\b/.test(q)) return { from: today, to: today };
  if (/\bthis year\b/.test(q)) return { from: `${y}-01-01`, to: today };
  const days = /\b(?:last|past) (\d{1,3}) days?\b/.exec(q);
  if (days) return { from: iso(new Date(t.getTime() - (Number(days[1]) - 1) * 86400000)), to: today };
  if (/\b(?:last|past) week\b/.test(q)) return { from: iso(new Date(t.getTime() - 6 * 86400000)), to: today };
  const month = new RegExp(`\\b(${MONTHS.join('|')})\\b(?:\\s+(\\d{4}))?`).exec(q);
  if (month) {
    const mi = MONTHS.indexOf(month[1]);
    const yy = month[2] ? Number(month[2]) : mi > m ? y - 1 : y;
    return { from: iso(utc(yy, mi, 1)), to: iso(utc(yy, mi + 1, 0)) };
  }
  return { from: iso(new Date(t.getTime() - 29 * 86400000)), to: today };
}

function name(question: string, after: RegExp): string | null {
  const m = after.exec(question);
  if (!m) return null;
  const words = question.slice(m.index + m[0].length).split(/\s+/).map((w) => w.replace(/[^\p{L}'-]/gu, ''));
  const picked: string[] = [];
  for (const w of words) {
    if (!w || STOP.has(w.toLowerCase())) break;
    picked.push(w);
    if (picked.length === 2) break;
  }
  return picked.length ? picked.join(' ') : null;
}

export function offlineParse(question: string, today: string): object {
  const q = question.toLowerCase();
  const r = range(q, today);
  if (/\b(largest|biggest|highest|maximum)\b/.test(q) && /\b(transfer|transaction|payment)s?\b/.test(q)) return { type: 3, counterparty: null, ...r };
  if (/\b(how many|number of|count of)\b/.test(q) && /\b(transfer|transaction|payment)s?\b/.test(q)) return { type: 4, counterparty: null, ...r };
  if (/\bhow much\b/.test(q) && /\b(send|sent|pay|paid|transfer|transferred|give|gave)\b/.test(q)) {
    const sentMe = /\b(send|sent|pay|paid|give|gave)\s+me\b/.test(q);
    if (sentMe) {
      const who = /how much did\s+([\p{L}' -]+?)\s+(?:send|sent|pay|paid|give|gave)\s+me/iu.exec(question)?.[1]?.trim() ?? null;
      return { type: 2, counterparty: who, ...r };
    }
    const who = name(question, /\b(?:to|paid|pay)\s+/i);
    return who ? { type: 1, counterparty: who, ...r } : { type: 0 };
  }
  if (/\b(receive|received|get|got)\b/.test(q) && /\b(how much|total)\b/.test(q)) {
    return { type: 2, counterparty: name(question, /\bfrom\s+/i), ...r };
  }
  return { type: 0 };
}
