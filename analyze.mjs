// Analyse when Cinema City opens new Dune dates / showtimes / releases seats.
// Usage: node analyze.mjs            (reads the history the GitHub monitor collects)
//        node analyze.mjs ./history  (reads a local folder instead)
// Add --telegram to send the report via the bot (needs TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).
const TG = process.argv.includes('--telegram');
const SRC = process.argv.slice(2).find((a) => !a.startsWith('--')) || 'https://raw.githubusercontent.com/IrinaGaly/dune-imax-monitor/data';
const out = [];
const origLog = console.log;
console.log = (...a) => { out.push(a.join(' ')); if (!TG) origLog(...a); };
process.on('beforeExit', async () => {
  if (!TG || !out.length) return;
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let body = out.join('\n').trim();
  if (body.length > 3800) body = body.slice(0, 3800) + '\n…(run node analyze.mjs for the full report)';
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, parse_mode: 'HTML', text: `📊 <b>Weekly Dune report</b>\n<pre>${esc(body)}</pre>` }),
  });
  origLog(r.ok ? 'sent to Telegram' : `telegram failed ${r.status} ${await r.text()}`);
  process.exit(r.ok ? 0 : 1);
});
const TZ = 'Europe/Prague';
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

async function load(name) {
  let text;
  if (/^https?:/.test(SRC)) {
    const r = await fetch(`${SRC}/${name}?t=${Date.now()}`);
    if (!r.ok) return [];
    text = await r.text();
  } else {
    const fs = await import('node:fs');
    const f = `${SRC}/${name}`;
    if (!fs.existsSync(f)) return [];
    text = fs.readFileSync(f, 'utf8');
  }
  const rows = parseCsv(text.trim());
  const head = rows.shift() || [];
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
function parseCsv(t) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) { if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell); rows.push(row);
  return rows;
}
const local = (iso) => {
  const d = new Date(iso);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', hour12: false })
    .formatToParts(d).map((p) => [p.type, p.value]));
  return { d, wd: parts.weekday, hour: +parts.hour, label: `${parts.weekday} ${parts.day}.${parts.month} ${parts.hour}:${parts.minute}` };
};
const daysBetween = (fromIso, toDate) => Math.round((new Date(toDate + 'T12:00:00Z') - new Date(fromIso)) / 864e5);
const bar = (n, max) => '█'.repeat(Math.round((n / Math.max(max, 1)) * 20)) + (n ? ` ${n}` : '');
function histogram(title, keys, counts) {
  console.log(`\n  ${title}`);
  const max = Math.max(...keys.map((k) => counts[k] || 0));
  for (const k of keys) console.log(`   ${String(k).padEnd(6)} ${bar(counts[k] || 0, max)}`);
}
const count = (arr, f) => arr.reduce((m, x) => ((m[f(x)] = (m[f(x)] || 0) + 1), m), {});
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

const [changes, runs] = await Promise.all([load('changes.csv'), load('runs.csv')]);
if (!runs.length) console.log('No history yet – the monitor needs to run for a while first.');
else {

const first = local(runs[0].checked_at_utc), last = local(runs.at(-1).checked_at_utc);
console.log(`\n🎬 Dune – Cinema City Prague history`);
console.log(`   tracking since ${first.label} → ${last.label}  (${runs.length} checks, ~30–45 min apart, so times are ±45 min)`);
console.log(`   now: ${runs.at(-1).dates_open} dates open, last date ${runs.at(-1).last_date}, ${runs.at(-1).imax_showtimes} IMAX showtimes`);

// 1) new dates
const dates = changes.filter((c) => c.type === 'date_added');
console.log(`\n📅 NEW DATES OPENED: ${dates.length}`);
const batches = Object.values(dates.reduce((m, c) => ((m[c.detected_at_utc] ??= []).push(c), m), {}));
for (const b of batches) {
  const t = local(b[0].detected_at_utc);
  const ahead = b.map((c) => daysBetween(c.detected_at_utc, c.show_date));
  console.log(`   ${t.label.padEnd(16)} +${b.length} day(s): ${b.map((c) => c.show_date.slice(5)).join(', ')}   (${Math.min(...ahead)}–${Math.max(...ahead)} days ahead)`);
}
if (batches.length) {
  const bt = batches.map((b) => local(b[0].detected_at_utc));
  histogram('by weekday', DAYS, count(bt, (t) => t.wd));
  histogram('by hour (Prague)', [...Array(24).keys()].filter((h) => bt.some((t) => t.hour === h)), count(bt, (t) => t.hour));
  console.log(`\n   typical: opens ~${median(dates.map((c) => daysBetween(c.detected_at_utc, c.show_date)))} days before the show date`);
}

// 2) new showtimes (IMAX + all)
const shows = changes.filter((c) => c.type === 'showtime_added');
const imax = shows.filter((c) => /IMAX/i.test(c.auditorium));
console.log(`\n🎞  NEW SHOWTIMES ADDED: ${shows.length} (IMAX: ${imax.length})`);
if (imax.length) {
  const t = imax.map((c) => local(c.detected_at_utc));
  histogram('IMAX additions by weekday', DAYS, count(t, (x) => x.wd));
  histogram('IMAX additions by hour', [...Array(24).keys()].filter((h) => t.some((x) => x.hour === h)), count(t, (x) => x.hour));
}

// 3) seats coming back on IMAX shows (cancellations / unpaid reservations released)
const rel = changes.filter((c) => c.type === 'seats_released' && /IMAX/i.test(c.auditorium));
console.log(`\n🪑 SEATS RELEASED ON IMAX SHOWS: ${rel.length} times`);
if (rel.length) {
  const t = rel.map((c) => local(c.detected_at_utc));
  histogram('by hour of day', [...Array(24).keys()].filter((h) => t.some((x) => x.hour === h)), count(t, (x) => x.hour));
  const before = count(rel, (c) => { const d = daysBetween(c.detected_at_utc, c.show_date); return d <= 0 ? 'same day' : d === 1 ? '1 day' : d <= 3 ? '2–3 days' : d <= 7 ? '4–7 days' : '8+ days'; });
  histogram('how long before the show', ['8+ days', '4–7 days', '2–3 days', '1 day', 'same day'], before);
}
console.log('');
}
