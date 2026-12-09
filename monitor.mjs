// Cinema City – Dune: Part Three IMAX seat monitor (all Prague cinemas, all dates)
// Alerts (does NOT buy) when good seats appear. Run: node monitor.mjs  (or: node monitor.mjs --once)
import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// ---------------- settings ----------------
const CFG = {
  filmId: '8105s2r',                 // Duna: část třetí
  cityGroup: 'prague',               // all Prague Cinema City locations (IMAX is currently only at Flora)
  auditoriumMatch: /IMAX/i,
  minStartHour: 10,                  // skip 9:00 morning shows
  minRow: Number(process.env.MIN_ROW || 5), // row 5 and further back
  seatFrom: 19, seatTo: 22,          // seat numbers 19..22 (center of the hall)
  wantSeats: 2,                      // 2 tickets needed
  minSeats: 2,                       // also alert for 2 together
  intervalMin: Number(process.env.INTERVAL_MIN || 5),
  fullRecheckMin: 30,                // re-read seat maps even if availability unchanged
  ntfyTopic: process.env.NTFY_TOPIC || '',  // optional phone push via ntfy.sh app
  tgToken: process.env.TELEGRAM_BOT_TOKEN || '', // optional Telegram bot
  tgChat: process.env.TELEGRAM_CHAT_ID || '',
  stateFile: new URL(process.env.STATE_FILE || './state.json', import.meta.url),
  activeHours: process.env.ACTIVE_HOURS || '',     // e.g. "10-18": only run in this window (Mac mode)
  openBrowser: !!process.env.OPEN_BROWSER,
  historyDir: process.env.HISTORY_DIR || '',       // e.g. "history": append CSV logs for later analysis         // open the booking page in your Chrome on a seat alert
};
const API = 'https://www.cinemacity.cz/cz/data-api-service/v1/quickbook/10101';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
// ------------------------------------------

const log = (...a) => console.log(new Date().toLocaleString('cs-CZ'), ...a);
const state = fs.existsSync(CFG.stateFile)
  ? JSON.parse(fs.readFileSync(CFG.stateFile, 'utf8'))
  : { knownEvents: {}, alerted: {}, firstRun: true };
const save = () => fs.writeFileSync(CFG.stateFile, JSON.stringify(state, null, 2));

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return (await r.json()).body;
}

let cinemas = null;
let allDune = [];
let currentDates = [];
async function listShowtimes() {
  cinemas ??= (await getJson(`${API}/cinemas/with-event/until/2027-12-31?attr=&lang=cs_CZ`)).cinemas
    .filter((c) => c.groupId === CFG.cityGroup);
  // every date on which Dune plays anywhere in Prague – a newly opened day shows up here first
  const { dates } = await getJson(`${API}/dates/in-group/${CFG.cityGroup}/with-film/${CFG.filmId}/until/2027-12-31?attr=&lang=cs_CZ`);
  const newDates = dates.filter((d) => !(state.knownDates || []).includes(d));
  if (newDates.length && state.knownDates && !state.firstRun) notify('📅 New Dune dates opened!', newDates.join(', '));
  state.knownDates = dates;
  currentDates = dates;
  const out = [];
  allDune = [];
  for (const d of dates) for (const c of cinemas) {
    const { events } = await getJson(`${API}/film-events/in-cinema/${c.id}/at-date/${d}?attr=&lang=cs_CZ`);
    for (const e of events) {
      e.cinemaName = c.displayName.split(',')[0];
      if (e.filmId === CFG.filmId) allDune.push(e);
      if (e.filmId !== CFG.filmId || !CFG.auditoriumMatch.test(e.auditorium)) continue;
      if (new Date(e.eventDateTime).getHours() < CFG.minStartHour) continue;
      out.push(e);
    }
  }
  return out;
}

// Open the real booking page in a headless browser and capture seat plan + live status.
async function readSeatMap(browser, ev) {
  const ctx = await browser.newContext({ userAgent: UA, locale: 'cs-CZ' });
  const page = await ctx.newPage();
  let plan, status;
  page.on('response', async (r) => {
    const u = r.url();
    try {
      if (u.includes('/api/seats/seatplan')) plan = await r.json();
      if (u.includes('/api/seats/seats-status')) status = (await r.json()).seats;
    } catch {}
  });
  try {
    await page.goto(`https://www.cinemacity.cz/cz/booking-router/launch/${ev.cinemaId}/${ev.id}?lang=cs`,
      { waitUntil: 'domcontentloaded', timeout: 60000 });
    for (let i = 0; i < 60 && !(plan && status); i++) await page.waitForTimeout(500);
  } finally {
    await ctx.close();
  }
  if (!plan || !status) throw new Error('seat map did not load');
  return { plan, status };
}

// Find runs of adjacent free seats in the wanted zone.
function findBlocks({ plan, status }) {
  const blocks = [];
  const step = (plan.rd?.seatRadius || 30) * 2;
  for (const [sk, sec] of Object.entries(plan.S)) for (const g of Object.values(sec.G)) {
    for (const [rk, row] of Object.entries(g.R)) {
      const rowNum = parseInt(row.n, 10);
      if (!(rowNum >= CFG.minRow)) continue;
      const seats = Object.entries(row.S)
        .map(([k, s]) => ({ num: parseInt(s.n, 10), cx: s.rd.cx, free: `${sk}_${k}_${rk}` in status }))
        .sort((a, b) => a.cx - b.cx);
      let run = [];
      const flush = () => { if (run.length >= CFG.minSeats) blocks.push({ row: rowNum, seats: run.map((s) => s.num) }); run = []; };
      for (const s of seats) {
        const ok = s.free && s.num >= CFG.seatFrom && s.num <= CFG.seatTo;
        const adjacent = run.length && Math.abs(s.cx - run[run.length - 1].cx) <= step * 1.1;
        if (!ok) { flush(); continue; }
        if (run.length && !adjacent) flush();
        run.push(s);
      }
      flush();
    }
  }
  return blocks;
}

const pending = [];
function notify(title, msg, url) {
  log('🔔', title, '-', msg);
  if (process.platform === 'darwin') {
    execFile('osascript', ['-e', `display notification ${JSON.stringify(msg)} with title ${JSON.stringify(title)} sound name "Glass"`], () => {});
    execFile('say', [title], () => {});
  }
  if (CFG.tgToken && CFG.tgChat) {
    const text = `${title}\n${msg}${url ? `\n\n👉 Book: ${url}` : ''}`;
    pending.push(fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CFG.tgChat, text, disable_web_page_preview: true }),
    }).then((r) => r.ok || log('telegram failed', r.status)).catch((e) => log('telegram failed', e.message)));
  }
  if (CFG.ntfyTopic) {
    pending.push(fetch(`https://ntfy.sh/${CFG.ntfyTopic}`, {
      method: 'POST', body: url ? `${msg}\n${url}` : msg,
      headers: { Title: title, Priority: 'urgent', Tags: 'film_projector', ...(url ? { Click: url } : {}) },
    }).catch((e) => log('ntfy failed', e.message)));
  }
}

const fmt = (e) => (e.cinemaName && !/Flora/.test(e.cinemaName) ? e.cinemaName + ' ' : '') + new Date(e.eventDateTime).toLocaleString('cs-CZ', { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

// ---- history log (for "when do they open new dates?" analysis) ----
const csv = (v) => /[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? '');
function appendCsv(name, header, rows) {
  if (!rows.length) return;
  const f = path.join(CFG.historyDir, name);
  const head = fs.existsSync(f) ? '' : header.join(',') + '\n';
  fs.appendFileSync(f, head + rows.map((r) => r.map(csv).join(',')).join('\n') + '\n');
}
function recordHistory() {
  if (!CFG.historyDir) return;
  fs.mkdirSync(CFG.historyDir, { recursive: true });
  const now = new Date().toISOString();
  const lastFile = path.join(CFG.historyDir, 'last-seen.json');
  const H = fs.existsSync(lastFile) ? JSON.parse(fs.readFileSync(lastFile, 'utf8')) : { dates: null, events: null };
  const changes = [];
  const evRow = (e) => [e.eventDateTime.slice(0, 10), e.eventDateTime.slice(11, 16), e.cinemaName, e.auditorium, e.id];
  const cur = Object.fromEntries(allDune.map((e) => [e.id, e]));
  if (H.dates) {
    for (const d of currentDates) if (!H.dates.includes(d)) changes.push([now, 'date_added', d, '', '', '', '', '']);
    for (const d of H.dates) if (!currentDates.includes(d) && d >= now.slice(0, 10)) changes.push([now, 'date_removed', d, '', '', '', '', '']);
  }
  if (H.events) {
    for (const e of allDune) {
      const old = H.events[e.id];
      if (!old) changes.push([now, 'showtime_added', ...evRow(e), `free ${e.availabilityRatio}`]);
      else if (e.availabilityRatio > old.ratio + 0.001) changes.push([now, 'seats_released', ...evRow(e), `${old.ratio} -> ${e.availabilityRatio}`]);
    }
    for (const [id, o] of Object.entries(H.events))
      if (!cur[id] && o.when > now) changes.push([now, 'showtime_removed', o.when.slice(0, 10), o.when.slice(11, 16), o.cinema, o.aud, id, '']);
  }
  appendCsv('changes.csv', ['detected_at_utc', 'type', 'show_date', 'show_time', 'cinema', 'auditorium', 'event_id', 'detail'], changes);
  appendCsv('availability.csv', ['checked_at_utc', 'event_id', 'cinema', 'auditorium', 'show_datetime', 'free_ratio'],
    allDune.filter((e) => CFG.auditoriumMatch.test(e.auditorium)).map((e) => [now, e.id, e.cinemaName, e.auditorium, e.eventDateTime, e.availabilityRatio]));
  appendCsv('runs.csv', ['checked_at_utc', 'dates_open', 'last_date', 'dune_showtimes', 'imax_showtimes'],
    [[now, currentDates.length, currentDates.at(-1) || '', allDune.length, allDune.filter((e) => CFG.auditoriumMatch.test(e.auditorium)).length]]);
  H.dates = currentDates;
  H.events = Object.fromEntries(allDune.map((e) => [e.id, { ratio: e.availabilityRatio, when: e.eventDateTime, cinema: e.cinemaName, aud: e.auditorium }]));
  fs.writeFileSync(lastFile, JSON.stringify(H));
  if (changes.length) log(`history: ${changes.length} change(s) logged`);
}

async function check(browser) {
  const events = await listShowtimes();
  log(`${events.length} IMAX showtimes (from ${CFG.minStartHour}:00)`);
  recordHistory();

  // 1) new showtimes / dates
  const fresh = events.filter((e) => !state.knownEvents[e.id]);
  if (fresh.length && !state.firstRun) {
    notify('🎬 New Dune IMAX showtimes!', fresh.map(fmt).join(', '), fresh[0].bookingRouterLaunchLink);
  }

  // 2) seat maps
  for (const e of events) {
    const prev = state.knownEvents[e.id];
    const due = !prev || prev.ratio !== e.availabilityRatio || Date.now() - (prev.checkedAt || 0) > CFG.fullRecheckMin * 60e3;
    state.knownEvents[e.id] = { ...prev, when: e.eventDateTime, ratio: e.availabilityRatio };
    if (e.soldOut || e.availabilityRatio === 0 || !due) continue;
    try {
      const blocks = findBlocks(await readSeatMap(browser, e));
      state.knownEvents[e.id].checkedAt = Date.now();
      const best = Math.max(0, ...blocks.map((b) => b.seats.length));
      const desc = blocks.map((b) => `row ${b.row}: ${b.seats.join(',')}`).join(' | ');
      log(`  ${fmt(e)}  free ${(e.availabilityRatio * 100).toFixed(0)}%  ${desc || 'no good seats'}`);
      const key = desc;
      if (blocks.length && state.alerted[e.id] !== key) {
        notify(best >= CFG.wantSeats ? `🍿 ${best} seats together – Dune IMAX ${fmt(e)}` : `2 seats together – Dune IMAX ${fmt(e)}`,
          desc, e.bookingRouterLaunchLink);
        log('  BOOK:', e.bookingRouterLaunchLink);
        if (CFG.openBrowser && process.platform === 'darwin') execFile('open', ['-a', 'Google Chrome', e.bookingRouterLaunchLink], () => {});
      }
      state.alerted[e.id] = blocks.length ? key : undefined;
    } catch (err) {
      log(`  ${fmt(e)}  seat map error: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 1500)); // be polite
  }
  state.firstRun = false;
  save();
}

if (CFG.activeHours) {
  const [from, to] = CFG.activeHours.split('-').map(Number);
  const h = new Date().getHours();
  if (h < from || h >= to) process.exit(0);
}
const browser = await chromium.launch({ headless: !process.env.HEADED });
const once = process.argv.includes('--once');
log(`Watching Dune IMAX in Prague: rows ${CFG.minRow}+, seats ${CFG.seatFrom}-${CFG.seatTo}, ${CFG.minSeats}+ together, every ${CFG.intervalMin} min`);
do {
  try { await check(browser); } catch (e) { log('check failed:', e.message); }
  if (once) break;
  const jitter = Math.random() * 60e3;
  await new Promise((r) => setTimeout(r, CFG.intervalMin * 60e3 + jitter));
} while (true);
await Promise.all(pending);
await browser.close();
