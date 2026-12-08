// Trade management recorder: how a position was handled while it was open.
//
// Brokers keep fills, not decisions. MT5 history shows the SL/TP a position
// opened with and the ones in force when it closed; cTrader's order history the
// same. What happened in between — a stop dragged to breakeven, widened, a
// target pulled in, size added — only shows in the open-position snapshots we
// receive (the MT5 EA / hosted worker on every trade change in live mode and
// on each run otherwise; cTrader when its positions are read). Each snapshot is
// compared with the last one and every change is kept per position, in the
// backend-only collection tradeMgmt/{uid}_{slot} (no client rules: clients
// can't read it). When the position's closed trade is imported, the changes are
// summarised onto the trade (mgmt + mgmtEvents), where the journal reads them.
//
// Nothing is guessed: a change between two snapshots is recorded at the time
// we saw it. Snapshots sent the moment the trader acted (MT5 live mode, the
// trader's own EA) are marked exact (x:1); periodic ones are not.
const store = require('./store');

const COL = 'tradeMgmt';
const MAX_EV = 40;                 // per position
const MAX_ORDER_EV = 150;          // pending-order history per slot
const KEEP_GONE_MS = 10 * 86400000;
const KEEP_SEEN_MS = 45 * 86400000;

function n(v) { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : 0; }   // 0 = no level
function lots(v) { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.round(x * 1e4) / 1e4 : 0; }
function diff(a, b) { return Math.abs(a - b) > Math.max(Math.abs(a), Math.abs(b), 1) * 1e-9; }
function key(s) { return String(s || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40); }
function ref(uid, slot) { return store.db.collection(COL).doc(key(uid) + '_' + key(slot)); }

// One snapshot → the position / pending-order changes since the last one.
// snap = { positions:[{ pid, pair, dir, lots, entry, sl, tp }], orders:[{ ticket, pair, type, price, sl, tp, volume, via }] | null }
// opts = { at, exact, complete } — complete: the list is every open position of the slot
// (positions missing from it have closed); cTrader lists that skipped a failed account are not.
function apply(doc, snap, opts) {
  const at = opts.at || Date.now(), x = opts.exact ? 1 : 0;
  const pos = Object.assign({}, doc.pos || {});
  const seen = new Set();
  (snap.positions || []).forEach((c) => {
    const pid = key(c.pid || c.id); if (!pid) return;
    seen.add(pid);
    const sl = n(c.sl), tp = n(c.tp), lt = lots(c.lots);
    const p = pos[pid];
    if (!p) {
      pos[pid] = { pair: String(c.pair || '').slice(0, 32), dir: c.dir === 'SHORT' ? 'SHORT' : 'LONG', entry: n(c.entry),
        lots: lt, sl, tp, first: { at, sl, tp, lots: lt, x }, seenAt: at, ev: [] };
      return;
    }
    const q = Object.assign({}, p, { ev: (p.ev || []).slice() });
    if (diff(sl, p.sl)) q.ev.push({ at, k: 'sl', from: p.sl, to: sl, x });
    if (diff(tp, p.tp)) q.ev.push({ at, k: 'tp', from: p.tp, to: tp, x });
    if (lt && p.lots && diff(lt, p.lots)) q.ev.push({ at, k: lt > p.lots ? 'add' : 'reduce', from: p.lots, to: lt, px: n(c.entry), x });
    if (q.ev.length > MAX_EV) q.ev = q.ev.slice(-MAX_EV);
    q.sl = sl; q.tp = tp; if (lt) q.lots = lt; if (n(c.entry)) q.entry = n(c.entry);
    q.seenAt = at; delete q.goneAt;
    pos[pid] = q;
  });
  if (opts.complete) Object.keys(pos).forEach((pid) => { if (!seen.has(pid) && !pos[pid].goneAt) pos[pid] = Object.assign({}, pos[pid], { goneAt: at }); });
  // Pending orders (MT5): placed, moved, removed. A position opened by a pending
  // order has the order's ticket as its position id, so the order's history
  // follows the position.
  let ord = doc.ord || {}, oev = (doc.oev || []).slice();
  if (Array.isArray(snap.orders)) {
    const cur = {};
    snap.orders.forEach((o) => {
      const t = key(o.ticket); if (!t) return;
      const v = { pair: String(o.pair || o.symbol || '').slice(0, 32), type: String(o.type || '').replace(/^ORDER_TYPE_/, '').toLowerCase().slice(0, 20),
        price: n(o.price), sl: n(o.sl), tp: n(o.tp), vol: lots(o.volume), via: String(o.via || '').slice(0, 10) };
      cur[t] = v;
      const p = ord[t];
      if (!p) oev.push(Object.assign({ at, k: 'placed', t, x }, v));
      else if (diff(v.price, p.price) || diff(v.sl, p.sl) || diff(v.tp, p.tp) || diff(v.vol, p.vol)) oev.push(Object.assign({ at, k: 'moved', t, x, fromPrice: p.price }, v));
    });
    // Gone from the list: filled if a position with its ticket is open now, else cancelled or expired.
    Object.keys(ord).forEach((t) => { if (!cur[t]) oev.push(Object.assign({ at, k: seen.has(t) ? 'filled' : 'removed', t, x }, ord[t])); });
    ord = cur;
    if (oev.length > MAX_ORDER_EV) oev = oev.slice(-MAX_ORDER_EV);
  }
  // housekeeping
  Object.keys(pos).forEach((pid) => {
    const p = pos[pid];
    if ((p.goneAt && at - p.goneAt > KEEP_GONE_MS) || at - (p.seenAt || 0) > KEEP_SEEN_MS) delete pos[pid];
  });
  return { pos, ord, oev, at };
}

async function record(uid, slot, snap, opts = {}) {
  if (!uid || !slot || !snap) return;
  const r = ref(uid, slot);
  await store.db.runTransaction(async (tx) => {
    const s = await tx.get(r);
    const next = apply(s.exists ? s.data() : {}, snap, opts);
    tx.set(r, Object.assign({ uid: String(uid), slot: String(slot) }, next));
  });
}

// ── summary of one position's handling, for its closed trade ───────────────
function side(t) { return String(t.direction || t.dir || '').toUpperCase().startsWith('S') ? -1 : 1; }
// One stop change, in the trader's terms. d = +1 long, -1 short.
function slKind(from, to, entry, d, risk) {
  if (!from && to) return 'added';
  if (from && !to) return 'removed';
  if (!from || !to) return '';
  if ((to - from) * d < 0) return 'widened';                 // further from the price it protects
  const tol = risk ? risk * 0.1 : entry * 0.0003;            // "at entry": within a tenth of the risk
  if (entry && Math.abs(to - entry) <= tol) return 'breakeven';
  if (entry && (to - entry) * d > 0) return 'locked';         // past entry: profit locked in
  return 'tightened';
}
function tpKind(from, to, entry, d) {
  if (!from && to) return 'added';
  if (from && !to) return 'removed';
  if (!from || !to) return '';
  return (to - from) * d > 0 ? 'extended' : 'pulled';
}

// trade: the normalized closed trade (entry, direction, sl / openSl / orderSl /
// closeSl, tp / openTp / orderTp / closeTp, entryDeals, partial…); events: the
// position's recorded changes (may be empty: then only what history shows).
function summarize(trade, events, first) {
  const d = side(trade), entry = n(trade.entry);
  // At entry: the stop on the opening fill, else the one sent with the order, else the first snapshot's.
  const sl0 = n(trade.openSl) || n(trade.orderSl) || (first ? n(first.sl) : 0);
  const tp0 = n(trade.openTp) || n(trade.orderTp) || (first ? n(first.tp) : 0);
  const risk = entry && sl0 ? Math.abs(entry - sl0) : 0;
  const ev = (events || []).filter((e) => e && (e.k === 'sl' || e.k === 'tp' || e.k === 'add' || e.k === 'reduce'));
  const out = { sl: [], tp: [] };
  const counts = { added: 0, removed: 0, widened: 0, tightened: 0, breakeven: 0, locked: 0 };
  const tpc = { added: 0, removed: 0, extended: 0, pulled: 0 };
  ev.forEach((e) => {
    if (e.k === 'sl') { const k = slKind(n(e.from), n(e.to), entry, d, risk); if (k) { counts[k]++; out.sl.push(k); } }
    if (e.k === 'tp') { const k = tpKind(n(e.from), n(e.to), entry, d); if (k) { tpc[k]++; out.tp.push(k); } }
  });
  // No recorded change but the stop / target at the close differs from the one at
  // entry: history alone proves it moved (once at least), but not when.
  // In force at the close: the closing fill's level, else the trade's effective level.
  const slEnd = n(trade.closeSl) || n(trade.sl), tpEnd = n(trade.closeTp) || n(trade.tp);
  let inferred = false;
  if (!ev.some((e) => e.k === 'sl')) {
    if (sl0 && slEnd && diff(sl0, slEnd)) { const k = slKind(sl0, slEnd, entry, d, risk); if (k) { counts[k]++; out.sl.push(k); inferred = true; } }
    else if (!sl0 && slEnd) { counts.added++; out.sl.push('added'); inferred = true; }
  }
  if (!ev.some((e) => e.k === 'tp')) {
    if (tp0 && tpEnd && diff(tp0, tpEnd)) { const k = tpKind(tp0, tpEnd, entry, d); if (k) { tpc[k]++; out.tp.push(k); inferred = true; } }
  }
  const adds = ev.filter((e) => e.k === 'add').length, entries = Number(trade.entryDeals) || 0;
  const m = {
    v: 1,
    initialSl: sl0 || null, initialTp: tp0 || null,
    slMoves: out.sl.length, tpMoves: out.tp.length,
    slToBreakeven: counts.breakeven > 0,
    slLockedProfit: counts.locked > 0,
    slTrailed: counts.locked + counts.tightened + counts.breakeven >= 2,
    slTightened: counts.tightened > 0,
    slWidened: counts.widened > 0,
    slRemoved: counts.removed > 0,
    // No stop at entry and one added more than 2 minutes later (seen as it happened).
    slAddedLate: !sl0 && ev.some((e) => e.k === 'sl' && !n(e.from) && n(e.to) && e.x && first && e.at - first.at > 120000),
    slAddedAfterEntry: !sl0 && counts.added > 0,
    tpPulled: tpc.pulled > 0, tpExtended: tpc.extended > 0, tpRemoved: tpc.removed > 0, tpAddedLate: !tp0 && tpc.added > 0,
    scaledIn: Math.max(adds, entries > 1 ? entries - 1 : 0),
    precise: ev.length > 0 && ev.every((e) => e.x),
    fromHistoryOnly: inferred && !ev.length,
  };
  // Added to a position that was losing: the fill price is worse than the first entry.
  const fills = Array.isArray(trade.fills) ? trade.fills : [];
  if (fills.length > 1 && entry) {
    const first = n(fills[0] && fills[0].p) || entry;
    m.addedToLoser = fills.slice(1).some((f) => n(f.p) && (n(f.p) - first) * d < 0);
    m.addedToWinner = fills.slice(1).some((f) => n(f.p) && (n(f.p) - first) * d > 0);
  }
  Object.keys(m).forEach((k) => { if (m[k] === false || m[k] === 0 || m[k] == null) delete m[k]; });
  m.v = 1;
  return m;
}

// Closed trades about to be written: add the position's recorded handling.
// Leaves trades without a position id alone. Never throws (a missing record
// just means no timeline).
async function attach(uid, slot, trades) {
  const list = (trades || []).filter((t) => t && t.positionId);
  if (!list.length) return trades;
  let doc = {};
  try { const s = await ref(uid, slot).get(); doc = s.exists ? s.data() : {}; } catch (e) { doc = {}; }
  const pos = doc.pos || {}, oev = doc.oev || [];
  list.forEach((t) => {
    const pid = key(t.positionId), p = pos[pid];
    const pend = oev.filter((e) => e.t === pid && (e.k === 'placed' || e.k === 'moved'))
      .map((e) => ({ at: e.at, k: e.k === 'placed' ? 'order' : 'order_moved', price: e.price || null, sl: e.sl || null, tp: e.tp || null, type: e.type || '', via: e.via || '', x: e.x || 0 }));
    const ev = (p && p.ev) || [];
    const m = summarize(t, ev, p && p.first);
    if (Object.keys(m).length > 1) t.mgmt = m;
    const timeline = pend.concat(ev.map((e) => ({ at: e.at, k: e.k, from: e.from || null, to: e.to || null, x: e.x || 0 })))
      .sort((a, b) => a.at - b.at).slice(-30);
    if (timeline.length) t.mgmtEvents = timeline;
    if (p && p.first && p.first.at) t.firstSeenAt = p.first.at;
  });
  return trades;
}

module.exports = { record, attach, summarize, _test: { apply, slKind, tpKind } };
