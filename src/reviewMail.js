// ══════════════════════════════════════════════════════════════
//  JOURNAL REVIEW EMAILS (weekly · monthly · quarterly · yearly)
// ══════════════════════════════════════════════════════════════
// After each week (Mon–Sun), month, quarter and year ends in the trader's own
// time zone, every member with a live paid plan gets a short review of that
// period, built only from their journal: P&L, the best and worst day,
// instrument, strategy, time, session and timeframe, the Psychology tab's index
// and behaviour flags, tilt, what made and what cost them money, and what to
// fix. When several periods end on the same day (a Sunday that is also the
// last day of a month, quarter or year) they go out together in ONE email.
//
// Sending rules, all enforced here:
//   • live paid plans only (Essential, Pro, Ultra, comp); free trials, lapsed
//     and refunded accounts get nothing
//   • journal accounts beyond the plan's account limit are left out, exactly as
//     the app locks them
//   • nothing is sent for a period with no closed trades
//   • at most once per period per person (reviewMail/{uid} records what was
//     sent; a short claim stops two runs sending the same email)
//   • periods that ended before this feature first ran are never sent, and a
//     period is only sent within 3 days of its end (no stale emails after
//     downtime)
//   • a daily cap (REVIEW_MAX_PER_DAY, default 250) so a busy 1st of the month
//     can't use up the Brevo allowance that receipts and password resets need;
//     whatever is over the cap goes the next day
//   • one-click opt-out (separate from product-update unsubscribes)
//   • REVIEW_EMAILS=off on Render switches the whole thing off
'use strict';
const crypto = require('crypto');
const psych = require('./reviewPsych');
const { reviewChartPng } = require('./reviewChart');

const DAY = 86400000, HOUR = 3600000;
const SEP = '__';
const TYPES = ['week', 'month', 'quarter', 'year'];
const ORDER = { year: 0, quarter: 1, month: 2, week: 3 };   // biggest first in a combined email
const SEND_HOUR = 7;            // local time the morning after the period ends
const STALE_DAYS = 3;
const CLAIM_MS = 15 * 60 * 1000;
const MAX_FAILS = 3;

let D = null;   // { db, admin, email, appUrl, backendBase, brandLogo, hmacKey, secretMatches, unsubPage, accountsFor, isComp }

const S = (v) => (v == null ? '' : String(v));
const esc = (s) => S(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { if (typeof v === 'number') return isFinite(v) ? v : 0; const n = parseFloat(S(v).replace(/[^0-9.\-eE]/g, '')); return isFinite(n) ? n : 0; };
const r2 = (n) => Math.round((+n || 0) * 100) / 100;
function money(v, plain) {
  const n = r2(v), a = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (n < 0 ? '-$' : plain ? '$' : '+$') + a;
}
const pct = (v) => Math.round(v) + '%';
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : (many || one + 's'));

// ── time zones ──────────────────────────────────────────────────
function validTz(tz) { if (!tz || typeof tz !== 'string' || tz.length > 64) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; } }
const _fmt = new Map();
function parts(ms, tz) {
  let f = _fmt.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short', hourCycle: 'h23' }); _fmt.set(tz, f); }
  const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[o.weekday];
  return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, min: +o.minute, wd };
}
// UTC ms of local midnight on y-m-d in tz (m is 1-12; day/month overflow is fine)
function midnight(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d);
  let t = guess;
  for (let i = 0; i < 3; i++) {
    const p = parts(t, tz);
    const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min);
    const off = asUtc - t;
    const next = guess - off;
    if (next === t) break;
    t = next;
  }
  return t;
}
const ymd = (y, m, d) => { const x = new Date(Date.UTC(y, m - 1, d)); return x.toISOString().slice(0, 10); };

// The most recent period of each type that has fully ended by `now` in tz.
// Returns { type, key, start, end (exclusive, UTC ms), endDay ('YYYY-MM-DD', last local day), label, short }.
function lastCompleted(type, now, tz) {
  const p = parts(now, tz);
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  if (type === 'week') {
    const back = (p.wd + 6) % 7;                       // days since this Monday
    const mon = new Date(Date.UTC(p.y, p.m - 1, p.d - back - 7));
    const Y = mon.getUTCFullYear(), M = mon.getUTCMonth() + 1, Dd = mon.getUTCDate();
    const start = midnight(Y, M, Dd, tz), end = midnight(Y, M, Dd + 7, tz);
    const sun = new Date(Date.UTC(Y, M - 1, Dd + 6));
    const fmt = (x, withMonth) => x.getUTCDate() + (withMonth ? ' ' + MONTHS[x.getUTCMonth()].slice(0, 3) : '');
    const sameMonth = mon.getUTCMonth() === sun.getUTCMonth();
    return { type, key: 'w:' + ymd(Y, M, Dd), start, end, endDay: ymd(Y, M, Dd + 6), label: 'Week of ' + fmt(mon, true), range: fmt(mon, !sameMonth) + '–' + fmt(sun, true) + ' ' + sun.getUTCFullYear(), short: 'the week', name: 'week' };
  }
  if (type === 'month') {
    const Y = p.m === 1 ? p.y - 1 : p.y, M = p.m === 1 ? 12 : p.m - 1;
    return { type, key: 'm:' + Y + '-' + String(M).padStart(2, '0'), start: midnight(Y, M, 1, tz), end: midnight(Y, M + 1, 1, tz), endDay: ymd(Y, M + 1, 0),
      label: MONTHS[M - 1] + ' ' + Y, range: MONTHS[M - 1] + ' ' + Y, short: MONTHS[M - 1], name: 'month' };
  }
  if (type === 'quarter') {
    const q = Math.floor((p.m - 1) / 3);              // current quarter 0..3
    const Y = q === 0 ? p.y - 1 : p.y, Q = q === 0 ? 4 : q;
    const m0 = (Q - 1) * 3 + 1;
    return { type, key: 'q:' + Y + '-Q' + Q, start: midnight(Y, m0, 1, tz), end: midnight(Y, m0 + 3, 1, tz), endDay: ymd(Y, m0 + 3, 0),
      label: 'Q' + Q + ' ' + Y, range: MONTHS[m0 - 1].slice(0, 3) + '–' + MONTHS[m0 + 1].slice(0, 3) + ' ' + Y, short: 'Q' + Q, name: 'quarter' };
  }
  const Y = p.y - 1;
  return { type: 'year', key: 'y:' + Y, start: midnight(Y, 1, 1, tz), end: midnight(Y + 1, 1, 1, tz), endDay: ymd(Y, 12, 31), label: String(Y), range: String(Y), short: String(Y), name: 'year' };
}
// The period just before `per` (for "vs last week"): an hour into `per`, the
// most recently completed period is exactly the one before it.
function previous(per, tz) { return lastCompleted(per.type, per.start + HOUR, tz); }

// Periods to send now, grouped so periods ending the same day share one email.
// sent: { week: key, month: key, … }. Oldest group first.
function dueGroups(now, tz, sent, since) {
  const due = [];
  for (const type of TYPES) {
    const per = lastCompleted(type, now, tz);
    if (sent && sent[type] === per.key) continue;
    if (per.end < since) continue;                          // ended before the feature existed
    if (now < per.end + SEND_HOUR * HOUR) continue;           // not yet morning after
    if (now - per.end > STALE_DAYS * DAY) continue;           // too old
    due.push(per);
  }
  const by = new Map();
  for (const per of due) { const g = by.get(per.endDay) || []; g.push(per); by.set(per.endDay, g); }
  return [...by.keys()].sort().map((k) => by.get(k).sort((a, b) => ORDER[a.type] - ORDER[b.type]));
}

// ── journal data ────────────────────────────────────────────────
function tsOf(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v > 1e11 ? v : v * 1000;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v.seconds) return v.seconds * 1000;
  const p = Date.parse(v); return isFinite(p) ? p : 0;
}
function resultOf(t, pnl) {
  const r = S(t.result).toUpperCase();
  if (r.indexOf('OPEN') > -1 || r.indexOf('PENDING') > -1) return 'OPEN';
  if (r === 'WIN' || r === 'LOSS' || r === 'BREAKEVEN') return r;
  if (r === 'BE') return 'BREAKEVEN';
  return pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'BREAKEVEN';
}
const isDemo = (t) => t.source === 'demo' || S(t.id).startsWith('demo-') || t.loadingPlaceholder;
function openMs(t) { return tsOf(t.openTime) || tsOf(t.entryTime) || tsOf(t.tradeDate) || tsOf(t.date) || tsOf(t.closeTime) || tsOf(t.createdAt); }
function imageOf(t) {
  const ok = (u) => typeof u === 'string' && /^https:\/\//.test(u) && u.length < 1500;
  if (ok(t.chartShot)) return t.chartShot;
  for (let i = 1; i <= 8; i++) if (ok(t['img' + i])) return t['img' + i];
  if (ok(t.image)) return t.image;
  return '';
}
// One record per closed trade (merged partials count once, as the app shows them).
function normalize(raw, acc) {
  const live = raw.filter((t) => t && !isDemo(t));
  const groups = new Map(), list = [];
  for (const t of live) { if (t.mergeGroup) { const g = groups.get(t.mergeGroup) || []; g.push(t); groups.set(t.mergeGroup, g); } else list.push([t, null]); }
  for (const g of groups.values()) list.push([g.find((x) => x.mergePrimary) || g[0], g]);
  const out = [];
  for (const [t, g] of list) {
    const pnl = g ? g.reduce((s, x) => s + num(x.pnl), 0) : num(t.pnl);
    const res = g ? resultOf({}, pnl) : resultOf(t, pnl);
    if (res === 'OPEN') continue;
    const o = openMs(t); if (!o) continue;
    const tags = (Array.isArray(t.tags) ? t.tags : S(t.tags).split(',')).map((x) => S(x).trim()).filter(Boolean);
    const auto = new Set(Array.isArray(t.autoTags) ? t.autoTags.map(S) : []);
    out.push({
      id: t.id, o, c: Math.max(o, tsOf(t.closeTime) || tsOf(t.exitTime) || o), pnl: r2(pnl), res, acc: acc.id, accName: acc.name, accMain: acc.main,
      sym: S(t.pair || t.symbol).toUpperCase().trim(), dir: /buy|long/i.test(S(t.direction)) ? 'Long' : /sell|short/i.test(S(t.direction)) ? 'Short' : '',
      session: S(t.session).trim(), strategy: S(t.strategy || t.model || t.setup).trim(), tf: S(t.timeframe || t.tf).trim().toUpperCase(),
      tags: tags.filter((x) => !auto.has(x)), img: imageOf(t),
    });
  }
  return out.sort((a, b) => a.o - b.o);
}
async function loadJournal(uid, plan) {
  const accs = await D.accountsFor(uid, plan);
  let trades = [], raw = [];
  for (const acc of accs) {
    const s = await D.db.collection('trades').where('uid', '==', acc.du).get();
    const docs = s.docs.map((d) => Object.assign({ id: d.id }, d.data() || {}, { accountId: acc.id }));
    raw = raw.concat(docs);
    trades = trades.concat(normalize(docs, acc));
  }
  trades.sort((a, b) => a.o - b.o);
  return { accs, trades, raw };
}

// ── numbers ─────────────────────────────────────────────────────
function stats(list) {
  const o = { n: list.length, wins: 0, losses: 0, be: 0, net: 0, gw: 0, gl: 0, dd: 0 };
  let eq = 0, peak = 0;
  for (const t of list) {
    o.net += t.pnl; eq += t.pnl; peak = Math.max(peak, eq); o.dd = Math.max(o.dd, peak - eq);
    if (t.res === 'WIN') o.wins++; else if (t.res === 'LOSS') o.losses++; else o.be++;
    if (t.pnl > 0) o.gw += t.pnl; else o.gl -= t.pnl;
  }
  const dec = o.wins + o.losses;
  o.wr = dec ? o.wins / dec * 100 : null;
  o.pf = o.gl > 0 ? o.gw / o.gl : null;
  o.avgW = o.wins ? o.gw / o.wins : null;
  o.avgL = o.losses ? o.gl / o.losses : null;
  o.net = r2(o.net);
  return o;
}
const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hh = (h) => String(h).padStart(2, '0') + ':00';
function group(list, keyFn) {
  const m = new Map();
  for (const t of list) {
    const v = keyFn(t);
    for (const k of (Array.isArray(v) ? v : [v])) { if (k == null || k === '') continue; const g = m.get(k) || []; g.push(t); m.set(k, g); }
  }
  return [...m.entries()].map(([k, g]) => Object.assign({ key: k, sig: g.map((t) => t.id).sort().join('|') }, stats(g)));
}
function dims(tz) {
  return [
    { id: 'day', label: 'Day', key: (t) => WD[parts(t.o, tz).wd], name: (k) => k + 's', many: true },
    { id: 'sym', label: 'Instrument', key: (t) => t.sym, name: (k) => k },
    { id: 'strategy', label: 'Strategy', key: (t) => t.strategy, name: (k) => k },
    { id: 'hour', label: 'Time', key: (t) => parts(t.o, tz).h, name: (k) => hh(k) + '–' + hh((+k + 1) % 24), fmt: (k) => hh(k) + '–' + hh((+k + 1) % 24) },
    { id: 'session', label: 'Session', key: (t) => t.session && !/^other$/i.test(t.session) ? t.session : '', name: (k) => k + ' session' },
    { id: 'tf', label: 'Timeframe', key: (t) => t.tf, name: (k) => k + ' entries' },
    { id: 'dir', label: 'Direction', key: (t) => t.dir, name: (k) => k + 's' },
  ];
}
// Best (net > 0) and worst (net < 0) of one dimension. Needs two or more
// groups so that "best" means something.
function bestWorst(list, dim, minN) {
  const g = group(list, dim.key).filter((x) => x.n >= (minN || 1));
  if (g.length < 2) return null;
  const byNet = g.slice().sort((a, b) => b.net - a.net || b.n - a.n);
  const best = byNet[0].net > 0 ? byNet[0] : null, worst = byNet[byNet.length - 1].net < 0 ? byNet[byNet.length - 1] : null;
  if (!best && !worst) return null;
  return { dim, best, worst, groups: g };
}

// ── tilt (same rules as ETW AI's tilt check in the app) ─────────
function tilt(list, tz) {
  if (list.length < 8) return null;
  const afterW = [], afterL = [], after2L = [], revenge = [], byDay = new Map();
  let streak = 0, maxStreak = 0;
  list.forEach((t, i) => {
    const pd = parts(t.o, tz), dk = ymd(pd.y, pd.m, pd.d); (byDay.get(dk) || byDay.set(dk, []).get(dk)).push(t);
    if (i) {
      const pv = list[i - 1];
      if (pv.res === 'WIN') afterW.push(t);
      if (pv.res === 'LOSS') { afterL.push(t); if (t.o - pv.c < 30 * 60000) revenge.push(t); }
      if (i > 1 && pv.res === 'LOSS' && list[i - 2].res === 'LOSS') after2L.push(t);
    }
    if (t.res === 'LOSS') { streak++; maxStreak = Math.max(maxStreak, streak); } else if (t.res === 'WIN') streak = 0;
  });
  const cnts = [...byDay.values()].map((x) => x.length).sort((a, b) => a - b), med = cnts[Math.floor(cnts.length / 2)] || 1;
  let busy = []; byDay.forEach((x) => { if (x.length > Math.max(3, med * 2)) busy = busy.concat(x); });
  const st = (L) => { const n = L.length, net = L.reduce((s, t) => s + t.pnl, 0); return { n, net: r2(net), avg: n ? net / n : 0 }; };
  const sW = st(afterW), sL = st(afterL), s2L = st(after2L), sR = st(revenge), sB = st(busy);
  let score = 0;
  if (sL.n >= 3 && sL.avg < sW.avg) score += Math.min(40, (sW.avg - sL.avg) / (Math.abs(sW.avg) + 1) * 40);
  if (sR.n >= 2 && sR.net < 0) score += 25;
  if (s2L.n >= 2 && s2L.net < 0) score += 15;
  if (sB.n && sB.net < 0) score += 15;
  if (maxStreak >= 4) score += 5;
  score = Math.round(Math.max(0, Math.min(100, score)));
  return { score, level: score >= 60 ? 'High' : score >= 30 ? 'Moderate' : 'Low', afterW: sW, afterL: sL, after2L: s2L, revenge: sR, busy: sB, maxStreak, busyCap: Math.max(3, med * 2) };
}

// ── what to fix, per behaviour the Psychology tab flags ─────────
const FLAG_FIX = {
  'Re-entered right after a loss': 'After a loss, wait at least 30 minutes before the next entry.',
  'Sized up after a loss': 'Keep the next trade after a loss at your normal size.',
  'Kept trading through a losing streak': 'Stop for the day after two losses in a row.',
  'Added to a losing position': 'Don’t add to a trade that is already losing.',
  'Risked far more than usual': 'Keep risk per trade at your usual amount.',
  'Risk above 2% of the account': 'Keep risk on any one trade under 2% of the account.',
  'Oversized position': 'Trade your usual size on every market.',
  'No stop loss': 'Place the stop loss with the order, every time.',
  'Stop moved further away': 'Leave the stop where you placed it.',
  'Stop removed': 'Never take the stop off an open trade.',
  'Stop added late': 'Place the stop with the order, not minutes later.',
  'Outsized loss': 'Cap the loss on any one trade at your normal stop.',
  'Closed a winner early': 'Let winners run to your target unless your exit rule says otherwise.',
  'Exited before the move': 'Let winners run to your target unless your exit rule says otherwise.',
  'Pulled the target in': 'Leave the take profit where you planned it.',
  'Bailed out before the stop': 'Give a trade room to reach your stop before cutting it.',
  'Shrank size after a loss': 'Keep your normal size after a loss; your plan didn’t change.',
  'Overstayed a winner': 'Take profit at your target instead of holding on for more.',
  'Gave back open profit': 'Move the stop to breakeven or take partial profit once a trade is 1R up.',
  'Held out for a big target': 'Use targets you normally reach.',
  'Target far beyond your norm': 'Use targets you normally reach.',
  'Pushed the target away': 'Leave the take profit where you planned it.',
  'Removed the target': 'Keep a take profit on every trade.',
  'Piled into the same market': 'One position per idea: no second entry minutes after the first.',
  'Overtrading': 'Set a maximum number of trades for the day and stop there.',
  'Sized up after a win streak': 'Keep your normal size after a run of wins.',
  'Straight back in after a big win': 'Take a break after a big win before the next trade.',
};
function dimFix(dimId, name, g, other, tz) {
  const ev = plural(g.n, 'trade') + ', ' + g.wins + ' won';
  switch (dimId) {
    case 'sym': return { what: esc(name), detail: ev, fix: 'Trade ' + esc(name) + ' smaller, or leave it until you’ve reviewed these trades.' };
    case 'session': return { what: esc(name), detail: ev, fix: 'Skip the ' + esc(name) + ' or trade it at half size.' };
    case 'day': return { what: esc(name), detail: ev, fix: 'Be stricter on ' + esc(name) + ': only A-grade setups.' };
    case 'hour': return { what: 'Entries at ' + esc(name), detail: ev, fix: 'Avoid opening trades between ' + esc(name.replace('–', ' and ')) + (tz && tz !== 'UTC' ? ' (your time).' : ' UTC.') };
    case 'strategy': return { what: esc(name), detail: ev, fix: 'Pause ' + esc(name) + ' and review these trades before taking it again.' };
    case 'tf': return { what: esc(name), detail: ev, fix: other ? 'Your ' + esc(other.key) + ' entries made ' + money(other.net) + '. Favour those.' : 'Review these entries before using that timeframe again.' };
    case 'dir': return { what: esc(name), detail: ev, fix: other ? other.key + 's made ' + money(other.net) + '. Be pickier with ' + esc(name.toLowerCase()) + '.' : 'Be pickier with ' + esc(name.toLowerCase()) + '.' };
    case 'tag': return { what: 'Trades tagged “' + esc(name) + '”', detail: ev, fix: 'Read back the trades tagged “' + esc(name) + '” and write one rule that stops the next one.' };
    default: return { what: esc(name), detail: ev, fix: '' };
  }
}

// ── one period, analysed ───────────────────────────────────────
function analysePeriod(per, prevPer, J, P, tz) {
  const inP = (t) => t.o >= per.start && t.o < per.end;
  const list = J.trades.filter(inP);
  if (!list.length) return null;
  const prev = J.trades.filter((t) => t.o >= prevPer.start && t.o < prevPer.end);
  const st = stats(list), pst = prev.length ? stats(prev) : null;
  const minN = per.type === 'week' ? 2 : 3;

  // days
  const days = group(list, (t) => { const p = parts(t.o, tz); return ymd(p.y, p.m, p.d); }).sort((a, b) => (a.key < b.key ? -1 : 1));
  const bestDay = days.slice().sort((a, b) => b.net - a.net)[0], worstDay = days.slice().sort((a, b) => a.net - b.net)[0];

  // best / worst table
  const D7 = dims(tz);
  const table = D7.map((d) => bestWorst(list, d, 1)).filter(Boolean);

  // psychology (the Psychology tab's own records, scored for this period)
  let ps = null;
  if (P && P.M && P.M.length) {
    const Mp = P.M.filter((m) => m.o >= per.start && m.o < per.end), Mq = P.M.filter((m) => m.o >= prevPer.start && m.o < prevPer.end);
    if (Mp.length >= 3) {
      const sc = psych.scoreSet(Mp, false), before = Mq.length >= 3 ? psych.scoreSet(Mq, false) : null;
      const flags = new Map();
      let flaggedNet = 0, flaggedN = 0, cleanNet = 0, cleanN = 0;
      Mp.forEach((m) => {
        if (m.flags.length) { flaggedN++; flaggedNet += m.pnl; } else { cleanN++; cleanNet += m.pnl; }
        const seen = new Set();
        m.flags.forEach((f) => { if (seen.has(f.label)) return; seen.add(f.label); const x = flags.get(f.label) || { label: f.label, e: f.e, n: 0, net: 0, ids: [] }; x.n++; x.net += m.pnl; x.ids.push(...(m.ids || [m.id])); flags.set(f.label, x); });
      });
      ps = { sc, before, band: psych.bandOf(sc.index), n: Mp.length, flags: [...flags.values()].map((x) => Object.assign(x, { net: r2(x.net), sig: x.ids.map(String).sort().join('|') })).sort((a, b) => a.net - b.net),
        flaggedNet: r2(flaggedNet), flaggedN, cleanNet: r2(cleanNet), cleanN };
    }
  }
  const tl = tilt(list, tz);

  // what made money
  const made = [];
  const gains = [];
  table.forEach((r) => { if (r.best && r.best.n >= minN) gains.push({ dim: r.dim, g: r.best }); });
  group(list, (t) => t.tags).filter((g) => g.n >= minN && g.net > 0).forEach((g) => gains.push({ dim: { id: 'tag', name: (k) => k }, g }));
  gains.sort((a, b) => b.g.net - a.g.net);
  // only things that matter: at least 10% of what the period made / lost
  const minGain = st.gw * 0.1, minLoss = Math.max(st.gl * 0.1, (st.avgL || 0) * 0.5);
  const usedDim = new Set(), usedSig = new Set();
  for (const x of gains) {
    if (made.length >= 3) break;
    if (x.g.net < minGain || usedDim.has(x.dim.id) || usedSig.has(x.g.sig)) continue;   // same trades as a line already shown
    usedDim.add(x.dim.id); usedSig.add(x.g.sig);
    const name = x.dim.id === 'tag' ? 'Trades tagged “' + esc(x.g.key) + '”' : esc(x.dim.name(x.g.key));
    const share = st.gw > 0 && x.g.net < st.gw ? ', ' + pct(x.g.net / st.gw * 100) + ' of gross profit' : '';
    made.push({ what: name, net: x.g.net, detail: plural(x.g.n, 'trade') + ', ' + x.g.wins + ' won' + share });
  }

  // what cost money, and the fix for each
  const leaks = [];
  if (ps) ps.flags.filter((f) => f.net < 0 && f.n >= 1).forEach((f) => leaks.push({ kind: 'flag', sig: f.sig, net: f.net, what: esc(f.label), detail: plural(f.n, 'trade'), fix: FLAG_FIX[f.label] || '' }));
  table.forEach((r) => {
    if (!r.worst || r.worst.n < minN) return;
    const other = r.best && (r.dim.id === 'tf' || r.dim.id === 'dir') ? r.best : null;
    leaks.push(Object.assign({ kind: r.dim.id, sig: r.worst.sig, net: r.worst.net }, dimFix(r.dim.id, r.dim.name(r.worst.key), r.worst, other, tz)));
  });
  group(list, (t) => t.tags).filter((g) => g.n >= minN && g.net < 0).forEach((g) => leaks.push(Object.assign({ kind: 'tag', sig: g.sig, net: g.net }, dimFix('tag', g.key, g))));
  // biggest cost first; on a tie a behaviour comes before a market or time (it's the thing to change)
  leaks.sort((a, b) => a.net - b.net || (a.kind === 'flag' ? -1 : 0) - (b.kind === 'flag' ? -1 : 0));
  const cost = [], fixes = [], seenFix = new Set(), seenKind = new Set(), seenSig = new Set();
  for (const l of leaks) {
    if (cost.length >= 3) break;
    if (-l.net < minLoss) break;   // sorted: everything after this is smaller
    if (l.kind !== 'flag' && seenKind.has(l.kind)) continue;
    if (l.sig && seenSig.has(l.sig)) continue;   // same trades as a line already shown
    seenKind.add(l.kind); if (l.sig) seenSig.add(l.sig);
    cost.push(l);
    if (l.fix && !seenFix.has(l.fix)) { seenFix.add(l.fix); fixes.push(l.fix); }
  }
  if (tl && tl.revenge.n >= 2 && tl.revenge.net < 0 && !seenFix.has(FLAG_FIX['Re-entered right after a loss']) && fixes.length < 3)
    fixes.push('Trades opened within 30 minutes of a loss lost ' + money(tl.revenge.net) + '. ' + FLAG_FIX['Re-entered right after a loss']);

  // best and worst trade
  const sorted = list.slice().sort((a, b) => b.pnl - a.pnl);
  const bestT = sorted[0].pnl > 0 ? sorted[0] : null, worstT = sorted[sorted.length - 1].pnl < 0 ? sorted[sorted.length - 1] : null;
  // nothing big enough to group: name the single trade that cost the most
  if (!cost.length && worstT && -worstT.pnl >= minLoss) {
    const pd = parts(worstT.o, tz);
    cost.push({ kind: 'trade', net: worstT.pnl, what: esc((worstT.sym || 'One trade') + (worstT.dir ? ' ' + worstT.dir.toLowerCase() : '')) + ' on ' + dayLabel(ymd(pd.y, pd.m, pd.d)), detail: 'one trade, ' + pct(-worstT.pnl / Math.max(st.gl, 1e-9) * 100) + ' of gross loss' });
  }

  // per-account split when more than one account traded
  const accts = group(list, (t) => t.accName);

  // chart series
  let eq = 0; const equity = list.map((t) => (eq += t.pnl));
  const bucket = per.type === 'week' || per.type === 'month' ? 'day' : per.type === 'quarter' ? 'week' : 'month';
  const bars = [], barKeys = [];
  if (bucket === 'day') { for (let t = per.start; t < per.end; t += DAY) { const p = parts(t + 12 * HOUR, tz); barKeys.push(ymd(p.y, p.m, p.d)); } }
  else if (bucket === 'week') { for (let t = per.start; t < per.end; t += 7 * DAY) barKeys.push(t); }
  else { for (let m = 0; m < 12; m++) barKeys.push(m + 1); }
  const sums = new Map(barKeys.map((k) => [k, 0]));
  list.forEach((t) => {
    let k;
    if (bucket === 'day') { const p = parts(t.o, tz); k = ymd(p.y, p.m, p.d); }
    else if (bucket === 'week') { k = barKeys.filter((x) => x <= t.o).pop(); }
    else k = parts(t.o, tz).m;
    if (sums.has(k)) sums.set(k, sums.get(k) + t.pnl);
  });
  barKeys.forEach((k) => bars.push(r2(sums.get(k))));

  return { per, prevPer, list, st, pst, days, bestDay, worstDay, table, ps, tl, made, cost, fixes, bestT, worstT, accts, equity, bars, bucket };
}

// ── the email ───────────────────────────────────────────────────
// Looks like the app in light mode: the purple top bar with the ETW JOURNAL
// wordmark, a soft grey page, white bordered cards, small uppercase card
// labels, big green / red figures with the coloured strip under each stat
// card (Dashboard), and label-left / value-right rows (Reports). Built with
// tables and inline styles so Gmail, Outlook and Apple Mail show it the same
// way; every block is full width so it reads the same on a phone.
const C = {
  bar: '#1c0d35', page: '#f7f7f9', card: '#ffffff', line: '#e6e4ec', rail: '#ebeaed',
  ink: '#15151a', text: '#3a3742', muted: '#6b6875', accent: '#57319b', mark: '#9060f3',
  up: '#12823f', down: '#dc2626', warn: '#d97706',
};
const FONT = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const HEAD = "Outfit,Inter,-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
const pnlColor = (v) => (v > 0 ? C.up : v < 0 ? C.down : C.ink);
const LBL = `font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${C.text}`;
const SUB = `font-size:12.5px;color:${C.muted};line-height:1.45`;
function dayLabel(key) { const [y, m, d] = key.split('-').map(Number); const x = new Date(Date.UTC(y, m - 1, d)); return WD[x.getUTCDay()].slice(0, 3) + ' ' + d + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]; }
function deepLink(t) { return D.appUrl + '/journal.html?go=trade&id=' + encodeURIComponent(t.id) + '&account=' + encodeURIComponent(t.accMain ? 'main' : t.acc); }
function cldJpg(u, w) { return /^https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\//.test(u) ? u.replace('/image/upload/', '/image/upload/c_limit,w_' + w + ',q_auto,f_jpg/') : u; }
function periodTitle(per) { return per.type === 'week' ? 'Week of ' + per.range : per.type === 'year' ? 'Year ' + per.label : per.label + (per.type === 'quarter' ? ' (' + per.range.replace(/ \d{4}$/, '') + ')' : ''); }
const NAME = { week: 'Weekly', month: 'Monthly', quarter: 'Quarterly', year: 'Yearly' };
function joinWords(arr) { return arr.length <= 1 ? arr.join('') : arr.slice(0, -1).join(', ') + ' and ' + arr[arr.length - 1]; }

// a white app card; label = the small uppercase title
function card(label, inner, pad) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${C.card};border:1px solid ${C.line};border-radius:10px;margin:0 0 12px"><tr><td style="padding:${pad || '16px 16px 14px'}">${label ? `<div style="${LBL};margin:0 0 10px">${label}</div>` : ''}${inner}</td></tr></table>`;
}
// Dashboard stat card: label, big figure, line under it, coloured strip at the bottom
function stat(label, value, color, sub, strip) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${C.card};border:1px solid ${C.line};border-bottom:3px solid ${strip};border-radius:10px"><tr><td class="kc" style="padding:14px 14px 12px">
    <div style="${LBL}">${label}</div><div class="kv" style="font-family:${HEAD};font-size:24px;font-weight:800;color:${color};margin:6px 0 3px;white-space:nowrap">${value}</div><div style="${SUB}">${sub || '&nbsp;'}</div></td></tr></table>`;
}
function kpis(a) {
  const st = a.st, p = a.pst, nm = a.per.name;
  const before = (v) => `${v} the ${nm} before`;
  const cells = [
    stat('Net P&amp;L', money(st.net), pnlColor(st.net), p ? before(money(p.net)) : plural(st.n, 'closed trade'), st.net >= 0 ? C.up : C.down),
    stat('Win %', st.wr == null ? '—' : pct(st.wr), C.ink, `${st.wins} won, ${st.losses} lost${p && p.wr != null ? '. ' + before(pct(p.wr)) : ''}`, C.accent),
    stat('Profit factor', st.pf == null ? (st.gw > 0 ? 'No losses' : '—') : st.pf.toFixed(2), C.ink, 'Gross win / gross loss', C.accent),
    stat('Max drawdown', st.dd > 0 ? money(-st.dd) : '$0.00', st.dd > 0 ? C.down : C.ink, `${plural(st.n, 'trade')}, ${plural(a.days.length, 'trading day')}`, C.accent),
  ];
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 12px"><tr><td width="50%" valign="top" style="padding:0 6px 12px 0">${cells[0]}</td><td width="50%" valign="top" style="padding:0 0 12px 6px">${cells[1]}</td></tr>
    <tr><td width="50%" valign="top" style="padding:0 6px 0 0">${cells[2]}</td><td width="50%" valign="top" style="padding:0 0 0 6px">${cells[3]}</td></tr></table>`;
}
// Reports-style row: label left, value right, optional line under the label
function row(label, value, color, sub, first) {
  return `<tr><td valign="top" style="padding:10px 0;${first ? '' : 'border-top:1px solid ' + C.line + ';'}font-size:14px;color:${C.ink};font-weight:600;line-height:1.35">${label}${sub ? `<div style="${SUB};font-weight:400;margin-top:2px">${sub}</div>` : ''}</td>
    <td valign="top" align="right" style="padding:10px 0 10px 12px;${first ? '' : 'border-top:1px solid ' + C.line + ';'}font-size:14px;font-weight:700;color:${color};white-space:nowrap">${value}</td></tr>`;
}
const rows = (html) => `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${html}</table>`;
function chartBlock(a, imgUrl) {
  const bits = [];
  if (a.bestDay && a.bestDay.net > 0) bits.push(row('Best day', money(a.bestDay.net), C.up, dayLabel(a.bestDay.key) + ', ' + plural(a.bestDay.n, 'trade'), !bits.length));
  if (a.worstDay && a.worstDay.net < 0) bits.push(row('Worst day', money(a.worstDay.net), C.down, dayLabel(a.worstDay.key) + ', ' + plural(a.worstDay.n, 'trade'), !bits.length));
  const per = a.bucket === 'day' ? 'day' : a.bucket;
  let pic;
  if (imgUrl) pic = `<img src="${esc(imgUrl)}" width="526" alt="Equity curve and P&amp;L per ${per}" style="display:block;width:100%;height:auto;border:0">`;
  else {
    const mx = Math.max(1e-9, ...a.bars.map(Math.abs)), neg = a.bars.some((x) => x < 0);
    const up = a.bars.map((v) => `<td valign="bottom" style="padding:0 2px;height:56px">${v > 0 ? `<div style="height:${Math.max(2, Math.round(v / mx * 52))}px;background:${C.up};font-size:0;line-height:0">&nbsp;</div>` : ''}</td>`).join('');
    const dn = neg ? `<tr>${a.bars.map((v) => `<td valign="top" style="padding:0 2px;height:56px">${v < 0 ? `<div style="height:${Math.max(2, Math.round(-v / mx * 52))}px;background:${C.down};font-size:0;line-height:0">&nbsp;</div>` : ''}</td>`).join('')}</tr>` : '';
    pic = `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="table-layout:fixed"><tr>${up}</tr><tr><td colspan="${a.bars.length}" style="border-top:1px solid ${C.line};font-size:0;line-height:0;height:1px">&nbsp;</td></tr>${dn}</table>`;
  }
  const legend = `<div style="${SUB};margin:8px 0 2px">${imgUrl ? 'Line: equity, trade by trade. ' : ''}Bars: P&amp;L per ${per}.</div>`;
  return card(imgUrl ? 'Equity curve' : 'P&amp;L per ' + per, pic + legend + (bits.length ? `<div style="margin-top:6px">${rows(bits.join(''))}</div>` : ''));
}
function moneyRows(label, items) {
  if (!items.length) return '';
  return card(label, rows(items.map((x, i) => row(x.what, money(x.net), pnlColor(x.net), x.detail, i === 0)).join('')));
}
function fixBlock(fixes) {
  if (!fixes.length) return '';
  return card('Fix next', rows(fixes.slice(0, 3).map((f, i) => `<tr><td valign="top" style="padding:9px 0;${i ? 'border-top:1px solid ' + C.line + ';' : ''}width:24px;font-size:14px;font-weight:800;color:${C.accent}">${i + 1}</td><td style="padding:9px 0;${i ? 'border-top:1px solid ' + C.line + ';' : ''}font-size:14px;line-height:1.45;color:${C.ink}">${f}</td></tr>`).join('')));
}
function tableBlock(a) {
  if (!a.table.length) return '';
  const cell = (g, dim, good) => g
    ? `<div style="font-size:13.5px;font-weight:600;color:${C.ink}">${esc(dim.fmt ? dim.fmt(g.key) : g.key)}</div><div style="font-size:13px;font-weight:700;color:${good ? C.up : C.down};white-space:nowrap">${money(g.net)}</div><div style="font-size:12px;color:${C.muted}">${plural(g.n, 'trade')}</div>`
    : `<div style="font-size:13px;color:${C.muted}">—</div>`;
  const th = (t, w) => `<td width="${w}" style="padding:0 0 8px;font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${C.muted}">${t}</td>`;
  const body = a.table.map((r) => `<tr><td valign="top" style="padding:9px 8px 9px 0;border-top:1px solid ${C.line};font-size:13px;color:${C.muted}">${r.dim.label}</td><td valign="top" style="padding:9px 8px 9px 0;border-top:1px solid ${C.line}">${cell(r.best, r.dim, true)}</td><td valign="top" style="padding:9px 0;border-top:1px solid ${C.line}">${cell(r.worst, r.dim, false)}</td></tr>`).join('');
  return card('Best and worst', `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="table-layout:fixed"><tr>${th('', '27%')}${th('Best', '36.5%')}${th('Worst', '36.5%')}</tr>${body}</table>`);
}
function psychBlock(a) {
  const ps = a.ps, tl = a.tl;
  let h = '';
  if (ps) {
    const tone = ps.band.tone === 'good' ? C.up : ps.band.tone === 'warn' ? C.warn : C.down;
    const diff = ps.before ? ps.sc.index - ps.before.index : null;
    const head = `<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td align="center" style="padding:2px 0 12px">
      <div style="font-family:${HEAD};font-size:44px;font-weight:800;color:${C.ink};line-height:1">${ps.sc.index}</div>
      <div style="font-size:11px;letter-spacing:1.2px;color:${C.muted};margin-top:4px">OUT OF 100</div>
      <div style="font-size:14px;font-weight:600;color:${C.ink};margin-top:8px"><span style="display:inline-block;width:9px;height:9px;border-radius:2px;background:${tone};margin-right:6px"></span>${ps.band.n}</div>
      ${diff != null ? `<div style="${SUB};margin-top:4px">This ${a.per.name} vs the ${a.per.name} before: <b style="color:${diff > 0 ? C.up : diff < 0 ? C.down : C.ink}">${diff > 0 ? '+' : ''}${diff}</b></div>` : ''}</td></tr></table>`;
    const counts = {}; ps.flags.forEach((f) => { counts[f.e] = (counts[f.e] || 0) + f.n; });
    const dimsHtml = psych.DIMS.map((d, i) => {
      const v = ps.sc[d.k], c = v >= 75 ? C.up : v >= 50 ? C.warn : C.down;
      return `<tr><td style="padding:${i ? 9 : 2}px 0 0;font-size:13.5px;font-weight:600;color:${C.ink}">${d.n}</td><td align="right" style="padding:${i ? 9 : 2}px 0 0;font-size:12.5px;color:${C.muted};white-space:nowrap">${plural(counts[d.k] || 0, 'trade')} <b style="color:${C.ink}">${v}</b></td></tr>
        <tr><td colspan="2" style="padding:5px 0 0"><div style="background:${C.rail};border-radius:3px;height:5px;font-size:0;line-height:0"><div style="width:${Math.max(2, v)}%;background:${c};border-radius:3px;height:5px;font-size:0;line-height:0">&nbsp;</div></div></td></tr>`;
    }).join('');
    const clean = ps.cleanN && ps.flaggedN ? rows(row('Clean vs emotional', `<span style="color:${pnlColor(ps.cleanNet)}">${money(ps.cleanNet)}</span> <span style="color:${C.muted};font-weight:400">vs</span> <span style="color:${pnlColor(ps.flaggedNet)}">${money(ps.flaggedNet)}</span>`, C.ink, `${ps.cleanN} clean, ${ps.flaggedN} with a behaviour flag`, true)) : '';
    h += card('Psychology index', head + rows(dimsHtml) + (clean ? `<div style="margin-top:12px;border-top:1px solid ${C.line}">${clean}</div>` : '') +
      `<div style="${SUB};margin-top:10px">${plural(ps.n, 'synced trade')} judged against your own baselines, the same way as Reports › Psychology.</div>`);
  }
  if (tl) {
    const c = tl.level === 'High' ? C.down : tl.level === 'Moderate' ? C.warn : C.up;
    const r = [];
    r.push(row('Tilt risk', `${tl.level} (${tl.score})`, c, '', true));
    if (tl.afterW.n) r.push(row('Next trade after a win', money(tl.afterW.avg), pnlColor(tl.afterW.avg), 'average of ' + plural(tl.afterW.n, 'trade')));
    if (tl.afterL.n) r.push(row('Next trade after a loss', money(tl.afterL.avg), pnlColor(tl.afterL.avg), 'average of ' + plural(tl.afterL.n, 'trade')));
    if (tl.revenge.n) r.push(row('Within 30 min of a loss', money(tl.revenge.net), pnlColor(tl.revenge.net), plural(tl.revenge.n, 'trade') + ', the revenge window'));
    if (tl.maxStreak >= 2) r.push(row('Longest losing streak', String(tl.maxStreak), C.ink, ''));
    h += card('Tilt check', rows(r.join('')));
  }
  return h;
}
function tradeCell(t, label) {
  const img = t.img ? `<a href="${esc(deepLink(t))}" style="display:block"><img src="${esc(cldJpg(t.img, 1060))}" width="250" alt="${esc(label + ', ' + t.sym)}" style="display:block;width:100%;height:auto;border:0;border-radius:9px 9px 0 0"></a>` : '';
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:${C.card};border:1px solid ${C.line};border-bottom:3px solid ${t.pnl >= 0 ? C.up : C.down};border-radius:10px">
    <tr><td style="padding:0">${img}</td></tr><tr><td style="padding:12px 12px 10px"><div style="${LBL}">${label}</div>
    <div style="font-family:${HEAD};font-size:20px;font-weight:800;color:${pnlColor(t.pnl)};margin:5px 0 1px;white-space:nowrap">${money(t.pnl)}</div>
    <div style="${SUB}">${esc(t.sym || 'Trade')}${t.dir ? ' ' + esc(t.dir.toLowerCase()) : ''}</div>
    <a href="${esc(deepLink(t))}" style="display:inline-block;margin-top:6px;font-size:13px;font-weight:600;color:${C.accent};text-decoration:none">Open trade</a></td></tr></table>`;
}
function tradesBlock(a) {
  if (!a.bestT && !a.worstT) return '';
  const L = a.bestT ? tradeCell(a.bestT, 'Best trade') : '', R = a.worstT ? tradeCell(a.worstT, 'Worst trade') : '';
  return `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:0 0 12px"><tr>${L && R ? `<td width="50%" valign="top" style="padding-right:6px">${L}</td><td width="50%" valign="top" style="padding-left:6px">${R}</td>` : `<td valign="top">${L || R}</td>`}</tr></table>`;
}
function acctLine(a) {
  if (a.accts.length < 2) return '';
  return card('Accounts', rows(a.accts.map((g, i) => row(esc(g.key), money(g.net), pnlColor(g.net), plural(g.n, 'trade'), i === 0)).join('')));
}
function sectionHtml(a, opts) {
  return `<tr><td style="padding:${opts.first ? 18 : 26}px 16px 4px">
    <div style="font-family:${HEAD};font-size:19px;font-weight:800;color:${C.ink};margin:0 0 12px">${esc(periodTitle(a.per))}</div>
    ${kpis(a)}${acctLine(a)}${chartBlock(a, opts.chart)}
    ${moneyRows('What made you money', a.made)}${moneyRows('What cost you money', a.cost)}${fixBlock(a.fixes)}
    ${tableBlock(a)}${psychBlock(a)}${opts.trades ? tradesBlock(a) : ''}
  </td></tr>`;
}
function subjectFor(A) {
  const top = A[0], st = top.st;
  if (A.length === 1) {
    const p = top.per;
    if (p.type === 'week') return `Your week: ${money(st.net)} over ${plural(st.n, 'trade')} (${p.range})`;
    return `${p.label} review: ${money(st.net)}${st.wr != null ? ', ' + pct(st.wr) + ' win rate' : ''}`;
  }
  const names = A.slice().sort((a, b) => ORDER[b.per.type] - ORDER[a.per.type]).map((a) => (a.per.type === 'week' ? 'your week' : a.per.label));
  names[0] = names[0].charAt(0).toUpperCase() + names[0].slice(1);
  return `${joinWords(names)} in review: ${money(st.net)} for ${top.per.type === 'year' ? 'the year' : top.per.short}`;
}
const strip = (s) => S(s).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
function preheaderFor(A) {
  const a = A[A.length - 1];
  if (a.cost[0]) return `Biggest cost: ${strip(a.cost[0].what)}, ${money(a.cost[0].net)}.`;
  if (a.made[0]) return `Most of it came from ${strip(a.made[0].what)}: ${money(a.made[0].net)}.`;
  return 'Your journal review.';
}
function emailHtml(name, A, charts, unsubUrl) {
  const head = A.length === 1 ? NAME[A[0].per.type] + ' review'
    : 'Your ' + joinWords(A.slice().sort((a, b) => ORDER[b.per.type] - ORDER[a.per.type]).map((a) => a.per.name)) + ' in one review';
  const sub = A.map((a) => esc(periodTitle(a.per))).join(' and ');
  const nm = esc(S(name).trim().split(/\s+/)[0] || '');
  const overview = A.length > 1 ? `<tr><td style="padding:16px 16px 0">${card('This email covers', rows(A.map((a, i) => row(esc(periodTitle(a.per)), money(a.st.net), pnlColor(a.st.net), plural(a.st.n, 'trade') + (a.st.wr != null ? ', ' + pct(a.st.wr) + ' won' : ''), i === 0)).join('')))}</td></tr>` : '';
  const sections = A.map((a, i) => sectionHtml(a, { first: i === 0, chart: charts[i], trades: i === 0 })).join('');
  const tzNote = A[0].tz === 'UTC' ? 'Times are UTC. Open ETW Journal once and the next review uses your own time zone.' : 'Times are in your time zone (' + esc(A[0].tz.replace(/_/g, ' ')) + ').';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>${esc(head)}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&amp;family=Outfit:wght@800;900&amp;display=swap" rel="stylesheet">
<style>@media (max-width:480px){.wrap{padding:0!important}.shell{border-radius:0!important}.kv{font-size:19px!important}.kc{padding:12px 10px 10px!important}}@media (max-width:350px){.kv{font-size:16px!important}}</style></head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(preheaderFor(A))}&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td class="wrap" align="center" style="padding:20px 10px">
<table class="shell" role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:${C.page};border-radius:12px;overflow:hidden;font-family:${FONT};color:${C.ink}">
<tr><td style="background:${C.bar};padding:14px 16px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td valign="middle" style="padding-right:10px"><img src="${esc(D.brandLogo)}" width="36" height="36" alt="" style="display:block;border:0;border-radius:9px"></td>
<td valign="middle" style="font-family:${HEAD};font-size:19px;font-weight:900;letter-spacing:.5px;color:#ffffff;white-space:nowrap">ETW <span style="color:${C.mark}">JOURNAL</span></td></tr></table></td></tr>
<tr><td style="background:${C.card};border-bottom:1px solid ${C.line};padding:14px 16px">
<div style="font-family:${HEAD};font-size:21px;font-weight:900;color:${C.ink}">${esc(head)}</div>
<div style="font-size:13px;color:${C.muted};margin-top:3px">${nm ? 'Hi ' + nm + '. ' : ''}${sub}, from your closed trades.</div></td></tr>
${overview}${sections}
<tr><td align="center" style="padding:12px 16px 22px"><a href="${esc(D.appUrl + '/journal.html?go=reports')}" style="display:inline-block;background:${C.accent};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 28px;border-radius:8px">Open Reports</a></td></tr>
<tr><td style="padding:16px 16px 24px;border-top:1px solid ${C.line};font-size:12px;line-height:1.6;color:${C.muted}">${tzNote} Demo trades are left out and split closes count as one trade. This is a summary of your own past trades, not financial advice.<br>
You get this because you have an ETW Journal plan. <a href="${esc(unsubUrl)}" style="color:${C.muted}">Stop review emails</a></td></tr>
</table></td></tr></table></body></html>`;
}
function emailText(name, A, unsubUrl) {
  const L = [];
  const nm = S(name).trim().split(/\s+/)[0];
  L.push((nm ? nm + ', this' : 'This') + ' is built from your closed trades.', '');
  for (const a of A) {
    const st = a.st;
    L.push(periodTitle(a.per).toUpperCase(), `Net P&L ${money(st.net)} | ${st.n} trades (${st.wins} won, ${st.losses} lost) | Win % ${st.wr == null ? '-' : pct(st.wr)} | Profit factor ${st.pf == null ? '-' : st.pf.toFixed(2)}`);
    if (a.bestDay && a.bestDay.net > 0) L.push('Best day: ' + dayLabel(a.bestDay.key) + ', ' + money(a.bestDay.net));
    if (a.worstDay && a.worstDay.net < 0) L.push('Worst day: ' + dayLabel(a.worstDay.key) + ', ' + money(a.worstDay.net));
    if (a.made.length) { L.push('', 'What made you money:'); a.made.forEach((x) => L.push('- ' + strip(x.what) + ': ' + money(x.net) + ' (' + strip(x.detail) + ')')); }
    if (a.cost.length) { L.push('', 'What cost you money:'); a.cost.forEach((x) => L.push('- ' + strip(x.what) + ': ' + money(x.net) + ' (' + strip(x.detail) + ')')); }
    if (a.fixes.length) { L.push('', 'Fix next:'); a.fixes.slice(0, 3).forEach((f, i) => L.push((i + 1) + '. ' + strip(f))); }
    if (a.ps) L.push('', 'Psychology index: ' + a.ps.sc.index + ' out of 100, ' + a.ps.band.n);
    if (a.tl) L.push('Tilt risk: ' + a.tl.level + ' (' + a.tl.score + ')');
    L.push('');
  }
  L.push('Open Reports: ' + D.appUrl + '/journal.html?go=reports', '', 'Stop review emails: ' + unsubUrl);
  return L.join('\n');
}

// ── chart image: drawn here, hosted on the app's Cloudinary ─────
async function uploadChart(png) {
  if (String(process.env.REVIEW_CHART_UPLOAD || 'on').toLowerCase() === 'off') return '';
  const cloud = process.env.REVIEW_CLOUDINARY_CLOUD || 'djhuavwfc', preset = process.env.REVIEW_CLOUDINARY_PRESET || 'etwjournal_unsigned';
  try {
    const fd = new FormData();
    fd.append('file', new Blob([png], { type: 'image/png' }), 'review.png');
    fd.append('upload_preset', preset);
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000);
    const r = await fetch('https://api.cloudinary.com/v1_1/' + encodeURIComponent(cloud) + '/image/upload', { method: 'POST', body: fd, signal: ctl.signal }).finally(() => clearTimeout(tm));
    if (!r.ok) { console.warn('[review] chart upload', r.status); return ''; }
    const j = await r.json();
    return /^https:\/\//.test(S(j.secure_url)) ? j.secure_url : '';
  } catch (e) { console.warn('[review] chart upload:', e.message); return ''; }
}

// ── build one email for one person ─────────────────────────────
async function build(user, plan, tz, group, opts) {
  const J = await loadJournal(user.uid, plan);
  const endAll = Math.max(...group.map((p) => p.end));
  psych.setTimeZone(tz);
  const P = psych.analyse(J.raw.filter((t) => !isDemo(t) && openMs(t) < endAll));
  const A = [];
  for (const per of group) {
    const a = analysePeriod(per, previous(per, tz), J, P, tz);
    if (a) { a.tz = tz; A.push(a); }
  }
  if (!A.length) return null;
  const charts = [];
  for (const a of A) {
    let url = '';
    if (!(opts && opts.noUpload)) { try { url = await uploadChart(reviewChartPng(a.equity, a.bars)); } catch (e) { url = ''; } }
    charts.push(url);
  }
  const unsub = await reviewsOffUrl(user.uid);
  return { subject: subjectFor(A), html: emailHtml(user.displayName, A, charts, unsub), text: emailText(user.displayName, A, unsub), unsub, A };
}

// ── members whose plan lapsed: a monthly "your journal is still here" ──
// Built from their own journal, but only a preview: the headline numbers, the
// chart, the single biggest gain and cost, and the psychology score. The full
// breakdown, fixes, tilt check and the weekly reviews stay with a paid plan.
const LAPSED_GRACE = 3 * DAY;   // a renewal still landing is not a lapse
function lapsedMonths() { const n = parseInt(process.env.REVIEW_LAPSED_MONTHS == null ? '6' : process.env.REVIEW_LAPSED_MONTHS, 10); return isFinite(n) ? Math.max(0, Math.min(24, n)) : 6; }
function lapsedHtml(name, a, chart, unsubUrl, endedAt, tz) {
  const nm = esc(S(name).trim().split(/\s+/)[0] || '');
  const ep = parts(endedAt, tz), ended = dayLabel(ymd(ep.y, ep.m, ep.d)).replace(/^\w+ /, '') + ' ' + ep.y;
  const lockedRows = ['Fix next: what to change, worked out from your own trades', 'Best and worst day, instrument, strategy, time, session and timeframe', 'The full psychology breakdown and tilt check', 'This review after every week, month, quarter and year', 'Broker auto-sync, so new trades journal themselves']
    .map((t, i) => `<tr><td style="padding:9px 0;${i ? 'border-top:1px solid ' + C.line + ';' : ''}font-size:14px;line-height:1.45;color:${C.ink}">${t}</td></tr>`).join('');
  const ps = a.ps ? card('Psychology index', rows(row(`${a.ps.band.n}`, `${a.ps.sc.index} <span style="font-weight:400;color:${C.muted}">out of 100</span>`, C.ink, plural(a.ps.n, 'synced trade') + ' judged against your own baselines', true))) : '';
  const pre = a.cost[0] ? `Your biggest cost in ${a.per.label}: ${strip(a.cost[0].what)}, ${money(a.cost[0].net)}.` : `${a.per.label} in your journal: ${money(a.st.net)}.`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>Your journal is still here</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800&amp;family=Outfit:wght@800;900&amp;display=swap" rel="stylesheet">
<style>@media (max-width:480px){.wrap{padding:0!important}.shell{border-radius:0!important}.kv{font-size:19px!important}.kc{padding:12px 10px 10px!important}}@media (max-width:350px){.kv{font-size:16px!important}}</style></head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%"><div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(pre)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td class="wrap" align="center" style="padding:20px 10px">
<table class="shell" role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:${C.page};border-radius:12px;overflow:hidden;font-family:${FONT};color:${C.ink}">
<tr><td style="background:${C.bar};padding:14px 16px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td valign="middle" style="padding-right:10px"><img src="${esc(D.brandLogo)}" width="36" height="36" alt="" style="display:block;border:0;border-radius:9px"></td>
<td valign="middle" style="font-family:${HEAD};font-size:19px;font-weight:900;letter-spacing:.5px;color:#ffffff;white-space:nowrap">ETW <span style="color:${C.mark}">JOURNAL</span></td></tr></table></td></tr>
<tr><td style="background:${C.card};border-bottom:1px solid ${C.line};padding:14px 16px">
<div style="font-family:${HEAD};font-size:21px;font-weight:900;color:${C.ink}">Your journal is still here</div>
<div style="font-size:13px;color:${C.muted};margin-top:3px">${nm ? 'Hi ' + nm + '. ' : ''}Your plan ended on ${esc(ended)}. Every trade you journaled is still saved. This is ${esc(a.per.label)}, your last month of trades.</div></td></tr>
<tr><td style="padding:18px 16px 4px">
<div style="font-family:${HEAD};font-size:19px;font-weight:800;color:${C.ink};margin:0 0 12px">${esc(periodTitle(a.per))}</div>
${kpis(a)}${chartBlock(a, chart)}${moneyRows('What made you money', a.made.slice(0, 1))}${moneyRows('What cost you money', a.cost.slice(0, 1))}${ps}
${card('With your plan back', rows(lockedRows))}
</td></tr>
<tr><td align="center" style="padding:10px 16px 6px"><a href="${esc(D.appUrl + '/payment')}" style="display:inline-block;background:${C.accent};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 28px;border-radius:8px">Reactivate my plan</a></td></tr>
<tr><td align="center" style="padding:4px 16px 22px;font-size:12.5px;color:${C.muted}">Plans from $7 a month. Cancel any time.</td></tr>
<tr><td style="padding:16px 16px 24px;border-top:1px solid ${C.line};font-size:12px;line-height:1.6;color:${C.muted}">Nothing in your journal has been deleted. This is a summary of your own past trades, not financial advice.<br>
You get this because you had an ETW Journal plan. <a href="${esc(unsubUrl)}" style="color:${C.muted}">Stop review emails</a></td></tr>
</table></td></tr></table></body></html>`;
}
function lapsedText(name, a, unsubUrl) {
  const nm = S(name).trim().split(/\s+/)[0], st = a.st, L = [];
  L.push((nm ? 'Hi ' + nm + '. ' : '') + 'Your journal is still here. Every trade you journaled is still saved.', '', a.per.label.toUpperCase() + ', your last month of trades',
    `Net P&L ${money(st.net)} | ${st.n} trades | Win % ${st.wr == null ? '-' : pct(st.wr)} | Profit factor ${st.pf == null ? '-' : st.pf.toFixed(2)}`);
  if (a.made[0]) L.push('Made you money: ' + strip(a.made[0].what) + ', ' + money(a.made[0].net));
  if (a.cost[0]) L.push('Cost you money: ' + strip(a.cost[0].what) + ', ' + money(a.cost[0].net));
  if (a.ps) L.push('Psychology index: ' + a.ps.sc.index + ' out of 100, ' + a.ps.band.n);
  L.push('', 'Reactivate your plan: ' + D.appUrl + '/payment', '', 'Stop review emails: ' + unsubUrl);
  return L.join('\n');
}
// The month of their most recent trade, analysed. null when there is nothing
// recent enough to show.
async function buildLapsed(user, plan, tz, endedAt, now, opts) {
  const J = await loadJournal(user.uid, plan);
  if (!J.trades.length) return null;
  const last = J.trades[J.trades.length - 1];
  if (now - last.o > (lapsedMonths() + 1) * 31 * DAY) return null;
  const lp = parts(last.o, tz);
  const per = lastCompleted('month', midnight(lp.y, lp.m + 1, 1, tz) + HOUR, tz);
  psych.setTimeZone(tz);
  const P = psych.analyse(J.raw.filter((t) => !isDemo(t) && openMs(t) < per.end));
  const a = analysePeriod(per, previous(per, tz), J, P, tz);
  if (!a) return null;
  a.tz = tz;
  let chart = '';
  if (!(opts && opts.noUpload)) { try { chart = await uploadChart(reviewChartPng(a.equity, a.bars)); } catch (e) { chart = ''; } }
  const unsub = await reviewsOffUrl(user.uid);
  return { subject: `${per.label} in your journal: ${money(a.st.net)} over ${plural(a.st.n, 'trade')}`, html: lapsedHtml(user.displayName, a, chart, unsub, endedAt, tz), text: lapsedText(user.displayName, a, unsub), unsub, A: [a] };
}
// Paid plans that ended between 3 days and REVIEW_LAPSED_MONTHS (default 6)
// months ago. Not: refunds and disputes (revoked), comp accounts, free trials
// that never paid, anyone back on a live plan, anyone who opted out of review
// emails or product updates.
async function lapsedMembers(now) {
  const months = lapsedMonths(); if (!months) return [];
  const snap = await D.db.collection('users').where('subscription.expiresAt', '>=', now - months * 31 * DAY).where('subscription.expiresAt', '<', now - LAPSED_GRACE).limit(3000).get();
  const out = [];
  for (const doc of snap.docs) {
    const d = doc.data() || {}, sub = d.subscription || {};
    if (sub.comp || sub.status === 'revoked' || !Number(sub.startedAt)) continue;
    if (d.emailPrefs && (d.emailPrefs.reviews === false || d.emailPrefs.announcements === false)) continue;
    let user = null; try { user = await D.admin.auth().getUser(doc.id); } catch (e) { continue; }
    if (!user || !user.email || user.disabled || planOf(user, now)) continue;
    out.push({ user, plan: String(sub.plan || 'essential').toLowerCase(), tz: validTz(d.reviewTz) ? d.reviewTz : 'UTC', endedAt: Number(sub.expiresAt) });
  }
  return out;
}

// ── opt-out link (signed per user; separate from product updates) ─
async function token(uid) { return crypto.createHmac('sha256', await D.hmacKey()).update('reviews|' + uid).digest('base64url').slice(0, 32); }
async function reviewsOffUrl(uid) { return D.backendBase() + '/api/email/reviews?u=' + encodeURIComponent(uid) + '&t=' + (await token(uid)); }
async function checkToken(q) {
  const uid = S(q && q.u), t = S(q && q.t);
  if (!/^[A-Za-z0-9_-]{6,128}$/.test(uid) || !t) return null;
  return D.secretMatches(t, await token(uid)) ? uid : null;
}

// ── who gets it ────────────────────────────────────────────────
function planOf(user, now) {
  const c = user.customClaims || {};
  const live = c.subscribed === true && (!c.expiresAt || (now || Date.now()) < Number(c.expiresAt));
  if (live) { if (c.trial === 'full') return null; return String(c.plan || 'essential').toLowerCase(); }
  if (user.emailVerified === true && D.isComp(user.email)) return 'pro';
  return null;
}
async function members() {
  const out = []; let pageToken;
  do {
    const page = await D.admin.auth().listUsers(1000, pageToken);
    for (const u of page.users) { if (!u.email || u.disabled) continue; const plan = planOf(u); if (plan) out.push({ user: u, plan }); }
    pageToken = page.pageToken;
  } while (pageToken);
  return out;
}

// ── state ──────────────────────────────────────────────────────
const stateRef = (uid) => D.db.collection('reviewMail').doc(uid);
const cfgRef = () => D.db.collection('serverConfig').doc('reviewMail');
let _since = null;
async function since() {
  if (_since) return _since;
  const env = Date.parse(process.env.REVIEW_SINCE || '');
  if (isFinite(env)) return (_since = env);
  await D.db.runTransaction(async (tx) => {
    const s = await tx.get(cfgRef());
    if (s.exists && Number(s.data().since)) { _since = Number(s.data().since); return; }
    _since = Date.now();
    tx.set(cfgRef(), { since: _since }, { merge: true });
  });
  return _since;
}
// Count a send against today's cap; false when the cap is reached.
async function takeQuota(cap, kind, kindCap) {
  const today = new Date().toISOString().slice(0, 10);
  let ok = false;
  await D.db.runTransaction(async (tx) => {
    const s = await tx.get(cfgRef()); const d = (s.exists && s.data().day) || {};
    const same = d.date === today, n = same ? Number(d.n || 0) : 0, k = same && kind ? Number(d[kind] || 0) : 0;
    if (n >= cap || (kind && k >= kindCap)) { ok = false; return; }
    ok = true;
    const day = { date: today, n: n + 1 }; if (same) Object.keys(d).forEach((x) => { if (x !== 'date' && x !== 'n') day[x] = d[x]; });
    if (kind) day[kind] = k + 1;
    tx.set(cfgRef(), { day }, { merge: true });
  });
  return ok;
}
// Claim one group for sending; returns false if already sent or another run has it.
async function claim(uid, group) {
  const gk = group.map((p) => p.key).join('+');
  let ok = false;
  await D.db.runTransaction(async (tx) => {
    const s = await tx.get(stateRef(uid)); const d = s.exists ? s.data() : {};
    const sent = d.sent || {};
    if (group.every((p) => sent[p.type] === p.key)) { ok = false; return; }
    if (d.claim && d.claim.key === gk && Date.now() - Number(d.claim.at || 0) < CLAIM_MS) { ok = false; return; }
    ok = true; tx.set(stateRef(uid), { claim: { key: gk, at: Date.now() } }, { merge: true });
  });
  return ok;
}
async function markDone(uid, group, extra) {
  const sent = {}; group.forEach((p) => { sent[p.type] = p.key; });
  await stateRef(uid).set(Object.assign({ sent, claim: null, lastAt: Date.now() }, extra || {}), { merge: true });
}

// ── the run ───────────────────────────────────────────────────
const _state = new Map();   // uid -> { sent, tz, off, fails, at }, re-read once a day (prefs changes update it directly)
let _running = false;
function enabled() { return String(process.env.REVIEW_EMAILS || 'on').toLowerCase() !== 'off'; }
// Cheap pre-check before any read: is any period type inside its sending
// window for any time zone (UTC-12 … UTC+14)?
function anyWindowOpen(now) {
  return TYPES.some((type) => {
    for (const off of [-12, 0, 14]) {
      const per = lastCompleted(type, now + off * HOUR, 'UTC');
      const end = per.end - off * HOUR;
      if (now >= end + (SEND_HOUR - 2) * HOUR && now - end <= STALE_DAYS * DAY + 14 * HOUR) return true;
    }
    return false;
  });
}
async function run(opts) {
  const o = Object.assign({ now: Date.now(), limit: 60 }, opts || {});
  const out = { sent: 0, skipped: 0, noTrades: 0, failed: 0, capped: false, checked: 0 };
  if (!enabled()) return Object.assign(out, { off: true });
  if (!D.email.configured()) return Object.assign(out, { notConfigured: true });
  if (_running) return Object.assign(out, { busy: true });
  if (!anyWindowOpen(o.now)) return Object.assign(out, { idle: true });
  _running = true;
  try {
    const start = await since();
    const cap = Math.max(1, parseInt(process.env.REVIEW_MAX_PER_DAY || '250', 10) || 250);
    const list = await members();
    for (const { user, plan } of list) {
      if (out.sent >= o.limit) break;
      out.checked++;
      let st = _state.get(user.uid);
      if (!st || o.now - st.at > DAY) {
        const [u, r] = await Promise.all([D.db.collection('users').doc(user.uid).get(), stateRef(user.uid).get()]);
        const ud = u.exists ? u.data() : {};
        st = { sent: (r.exists && r.data().sent) || {}, tz: validTz(ud.reviewTz) ? ud.reviewTz : 'UTC', off: !!(ud.emailPrefs && ud.emailPrefs.reviews === false), fails: (r.exists && r.data().fails) || {}, at: o.now };
        _state.set(user.uid, st);
      }
      if (st.off) { out.skipped++; continue; }
      const groups = dueGroups(o.now, st.tz, st.sent, start);
      for (const group of groups) {
        if (out.sent >= o.limit) break;
        if (!(await claim(user.uid, group))) { group.forEach((p) => { st.sent[p.type] = p.key; }); continue; }
        let mail = null;
        try { mail = await build(user, plan, st.tz, group); }
        catch (e) { console.warn('[review] build ' + user.uid + ':', e.message); await stateRef(user.uid).set({ claim: null }, { merge: true }); out.failed++; continue; }
        if (!mail) { await markDone(user.uid, group, { lastSkip: 'no-trades' }); group.forEach((p) => { st.sent[p.type] = p.key; }); out.noTrades++; continue; }
        if (!(await takeQuota(cap))) { await stateRef(user.uid).set({ claim: null }, { merge: true }); out.capped = true; return out; }
        const r = await D.email.sendEmailVerbose({ to: user.email, toName: user.displayName || '', subject: mail.subject, html: mail.html, text: mail.text,
          headers: { 'List-Unsubscribe': '<' + mail.unsub + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
        const gk = group.map((p) => p.key).join('+');
        if (r.ok) {
          await markDone(user.uid, group, { lastMessageId: r.messageId || null });
          group.forEach((p) => { st.sent[p.type] = p.key; });
          out.sent++;
        } else {
          const n = Number((st.fails || {})[gk] || 0) + 1;
          st.fails = { [gk]: n };
          if (n >= MAX_FAILS || r.status === 400) { await markDone(user.uid, group, { fails: st.fails, lastError: r.reason || 'failed' }); group.forEach((p) => { st.sent[p.type] = p.key; }); }
          else await stateRef(user.uid).set({ claim: null, fails: st.fails }, { merge: true });
          out.failed++;
          if (r.status === 429 || r.reason === 'not_configured') return out;
        }
        await new Promise((ok) => setTimeout(ok, 300));
      }
    }
    // Then members whose plan lapsed: once a month, after everyone with a live
    // plan has had theirs, and within their own smaller daily allowance.
    if (out.sent < o.limit) await runLapsed(o, out, start, cap);
    return out;
  } finally { _running = false; }
}
const _lapsedDone = new Map();   // uid -> month key handled
async function runLapsed(o, out, start, cap) {
  const lcap = Math.max(0, parseInt(process.env.REVIEW_LAPSED_MAX_PER_DAY == null ? '100' : process.env.REVIEW_LAPSED_MAX_PER_DAY, 10) || 0);
  if (!lcap || !lapsedMonths()) return;
  // only near a month end, in any time zone
  const mOpen = [-12, 0, 14].some((off) => { const per = lastCompleted('month', o.now + off * HOUR, 'UTC'), end = per.end - off * HOUR; return o.now >= end + (SEND_HOUR - 2) * HOUR && o.now - end <= STALE_DAYS * DAY + 14 * HOUR; });
  if (!mOpen) return;
  out.lapsedSent = out.lapsedSent || 0;
  const list = await lapsedMembers(o.now);
  for (const m of list) {
    if (out.sent >= o.limit) return;
    const per = lastCompleted('month', o.now, m.tz);
    if (_lapsedDone.get(m.user.uid) === per.key) continue;
    if (per.end < start || o.now < per.end + SEND_HOUR * HOUR || o.now - per.end > STALE_DAYS * DAY) continue;
    // claim this month for this person
    let ok = false;
    await D.db.runTransaction(async (tx) => {
      const s = await tx.get(stateRef(m.user.uid)); const d = s.exists ? s.data() : {};
      if (d.lapsed === per.key) return;
      if (d.lapsedClaim && d.lapsedClaim.key === per.key && o.now - Number(d.lapsedClaim.at || 0) < CLAIM_MS) return;
      ok = true; tx.set(stateRef(m.user.uid), { lapsedClaim: { key: per.key, at: o.now } }, { merge: true });
    });
    if (!ok) { _lapsedDone.set(m.user.uid, per.key); continue; }
    const done = (extra) => stateRef(m.user.uid).set(Object.assign({ lapsed: per.key, lapsedClaim: null, lapsedAt: Date.now() }, extra || {}), { merge: true }).then(() => _lapsedDone.set(m.user.uid, per.key));
    let mail = null;
    try { mail = await buildLapsed(m.user, m.plan, m.tz, m.endedAt, o.now); }
    catch (e) { console.warn('[review] lapsed build ' + m.user.uid + ':', e.message); await stateRef(m.user.uid).set({ lapsedClaim: null }, { merge: true }); out.failed++; continue; }
    if (!mail) { await done({ lapsedSkip: 'no-recent-trades' }); out.noTrades++; continue; }
    if (!(await takeQuota(cap, 'lapsed', lcap))) { await stateRef(m.user.uid).set({ lapsedClaim: null }, { merge: true }); out.capped = true; return; }
    const r = await D.email.sendEmailVerbose({ to: m.user.email, toName: m.user.displayName || '', subject: mail.subject, html: mail.html, text: mail.text,
      headers: { 'List-Unsubscribe': '<' + mail.unsub + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
    if (r.ok) { await done({ lapsedMessageId: r.messageId || null }); out.sent++; out.lapsedSent++; }
    else { await done({ lapsedError: r.reason || 'failed' }); out.failed++; if (r.status === 429) return; }
    await new Promise((res) => setTimeout(res, 300));
  }
}

// ── routes ─────────────────────────────────────────────────────
function mount(app, deps) {
  D = deps;
  const { requireAuth, requireAdmin, limiter } = deps;

  // The app tells us the trader's time zone (once a day), so weeks and days
  // in their review match their own calendar. Also lets them switch reviews on/off.
  app.post('/api/review/prefs', limiter, requireAuth, async (req, res) => {
    try {
      const b = req.body || {}, patch = {};
      if (b.tz != null) { if (!validTz(S(b.tz))) return res.status(400).json({ error: 'Unknown time zone.' }); patch.reviewTz = S(b.tz); }
      if (typeof b.reviews === 'boolean') patch.emailPrefs = { reviews: b.reviews };
      if (Object.keys(patch).length) await D.db.collection('users').doc(req.uid).set(patch, { merge: true });
      const st = _state.get(req.uid); if (st) { if (patch.reviewTz) st.tz = patch.reviewTz; if (patch.emailPrefs) st.off = !patch.emailPrefs.reviews; }
      res.json({ ok: true });
    } catch (e) { console.warn('review prefs:', e.message); res.status(500).json({ error: 'Could not save.' }); }
  });

  // Opt-out page and one-click POST (mail apps), plus switching back on.
  app.get('/api/email/reviews', limiter, async (req, res) => {
    try {
      const uid = await checkToken(req.query);
      if (!uid) return res.status(400).type('html').send(D.unsubPage('This link isn’t valid', 'It may have been copied incompletely. Open it again from the email.'));
      const q = 'u=' + encodeURIComponent(uid) + '&t=' + encodeURIComponent(S(req.query.t));
      const btn = (label, on) => `<form method="post" action="/api/email/reviews?${q}${on ? '&on=1' : ''}" style="margin-top:22px"><button style="width:100%;padding:13px;border:0;border-radius:12px;background:linear-gradient(135deg,#7C3AED,#DB2777);color:#fff;font-weight:700;font-size:15px;cursor:pointer">${label}</button></form>`;
      res.type('html').send(D.unsubPage('Stop review emails?', 'You won’t get the weekly, monthly, quarterly and yearly reviews of your journal any more. Receipts, password resets and security alerts still arrive.', btn('Stop review emails', false)));
    } catch (e) { console.error('reviews opt-out page:', e.message); res.status(500).type('html').send(D.unsubPage('Something went wrong', 'Please try again in a minute.')); }
  });
  app.post('/api/email/reviews', limiter, async (req, res) => {
    try {
      const uid = await checkToken(req.query);
      if (!uid) return res.status(400).type('html').send(D.unsubPage('This link isn’t valid', 'Open it again from the email.'));
      const on = S(req.query.on) === '1';
      await D.db.collection('users').doc(uid).set({ emailPrefs: { reviews: on, reviewsAt: Date.now() } }, { merge: true });
      const st = _state.get(uid); if (st) st.off = !on;
      const q = 'u=' + encodeURIComponent(uid) + '&t=' + encodeURIComponent(S(req.query.t));
      if (on) return res.type('html').send(D.unsubPage('Review emails are on', 'Your next review arrives the morning after the week, month, quarter or year ends.'));
      res.type('html').send(D.unsubPage('Review emails stopped', 'You won’t get journal review emails any more. Your account and journal are unaffected.',
        `<form method="post" action="/api/email/reviews?${q}&on=1" style="margin-top:18px"><button style="background:none;border:0;color:#a7a1bf;text-decoration:underline;font-size:14px;cursor:pointer">Changed your mind? Turn them back on</button></form>`));
    } catch (e) { console.error('reviews opt-out:', e.message); res.status(500).type('html').send(D.unsubPage('Something went wrong', 'Please try again in a minute.')); }
  });

  // Admin: preview a review for one member, or send it to a test address.
  // Body: { email | uid, types?: ['week','month',…], at?: ISO date (pretend "now"), testTo? }
  // Never marks anything as sent, so the real email still goes out on time.
  app.post('/api/admin/review/preview', limiter, requireAdmin, async (req, res) => {
    try {
      const b = req.body || {};
      const user = b.uid ? await D.admin.auth().getUser(S(b.uid)) : await D.admin.auth().getUserByEmail(S(b.email));
      const plan = planOf(user);
      const u = await D.db.collection('users').doc(user.uid).get();
      const tz = validTz(S(b.tz)) ? S(b.tz) : validTz(u.exists && u.data().reviewTz) ? u.data().reviewTz : 'UTC';
      const now = b.at ? Date.parse(b.at) : Date.now();
      if (!isFinite(now)) return res.status(400).json({ error: 'at must be a date.' });
      const types = (Array.isArray(b.types) && b.types.length ? b.types : ['week']).filter((x) => TYPES.includes(x));
      const group = types.map((t) => lastCompleted(t, now, tz)).sort((x, y) => ORDER[x.type] - ORDER[y.type]);
      // {"lapsed": true} previews the email a member gets after their plan ends
      const mail = b.lapsed ? await buildLapsed(user, plan || 'essential', tz, Number((u.exists && u.data().subscription || {}).expiresAt) || now - 10 * DAY, now)
        : await build(user, plan || 'essential', tz, group);
      if (!mail) return res.json({ ok: true, empty: true, plan, tz, periods: group.map((p) => p.key), note: 'No closed trades in these periods.' });
      const out = { ok: true, plan, livePlan: !!plan, tz, periods: group.map((p) => p.key), subject: mail.subject };
      if (b.testTo) {
        const r = await D.email.sendEmailVerbose({ to: S(b.testTo), toName: '', subject: '[Test] ' + mail.subject, html: mail.html, text: mail.text });
        Object.assign(out, { sentTo: S(b.testTo), result: r });
      } else out.html = mail.html;
      res.json(out);
    } catch (e) { console.warn('review preview:', e.message); res.status(500).json({ error: e.message }); }
  });

  // Manual / external-cron trigger (same CRON_SECRET as the daily sweep).
  app.all('/api/cron/reviews', limiter, async (req, res) => {
    const secret = process.env.CRON_SECRET || '';
    if (!secret) return res.status(503).json({ error: 'CRON_SECRET is not set on the server.' });
    if (!D.secretMatches(req.get('X-Cron-Key') || S(req.query && req.query.key), secret)) return res.status(403).json({ error: 'forbidden' });
    try { res.json({ ok: true, ...(await run({ limit: Math.min(200, parseInt(req.query.limit, 10) || 60) })) }); }
    catch (e) { console.error('cron/reviews:', e.message); res.status(500).json({ error: 'run failed' }); }
  });

  // Runs by itself every hour; most hours it returns straight away (no reads).
  if (!deps.noTimer) {
    setTimeout(() => { run().then(logRun).catch((e) => console.warn('[review] run:', e.message)); }, 2 * 60 * 1000);
    setInterval(() => { run().then(logRun).catch((e) => console.warn('[review] run:', e.message)); }, HOUR);
  }
}
function logRun(r) { if (r && (r.sent || r.failed || r.capped)) console.log('[review] run', JSON.stringify(r)); }

module.exports = { mount, run, _t: { buildLapsed, lapsedMembers, lastCompleted, dueGroups, previous, analysePeriod, normalize, stats, build, emailHtml, planOf, tilt, midnight, parts, setDeps: (d) => { D = d; }, anyWindowOpen } };
