// Server copy of the app's Reports › Psychology engine (journal.html,
// <script id="etw-psych-index">): the same records, baselines, detectors and
// scores, so the review emails say exactly what the Psychology tab says.
// Differences, all because the server has no browser: no price-path
// (Excursion) data, no account size from the device, and calendar days are
// counted in the trader's time zone (set with setTimeZone).
// Keep in step with the app when its detectors change.
'use strict';
let TZ = 'UTC';
const _dayFmt = new Map();
function localDay(ms) {
  let f = _dayFmt.get(TZ);
  if (!f) { try { f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch (e) { f = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }); } _dayFmt.set(TZ, f); }
  return f.format(new Date(ms));
}
function holdMinutes(t) {
  const h = parseFloat(t && t.holdMinutes);
  return isFinite(h) && h > 0 ? h : 0;
}
// What the browser code reads off window, supplied here.
const window = {
  etwHoldMinutes: holdMinutes,
  money: (v) => (v >= 0 ? '+$' : '-$') + Math.abs(Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
};
(function () {
  var DIMS = [
    { k:'fear',    n:'Fear',           w:1.0, d:'Closing winners before target, bailing out of trades before the stop is tested, shrinking size after a loss.' },
    { k:'greed',   n:'Greed',          w:1.0, d:'Holding winners far longer than usual, giving back open profit, aiming for targets far beyond your normal R:R.' },
    { k:'revenge', n:'Revenge',        w:1.3, d:'Re-entering within minutes of a loss, sizing up right after a loss, trading on through a losing streak.' },
    { k:'risk',    n:'Overrisking',    w:1.3, d:'Risk far above your own baseline, trades without a stop, stops moved further away, outsized losses.' },
    { k:'fomo',    n:'FOMO & Impulse', w:0.9, d:'Piling into the same market minutes after the last entry and taking far more trades than usual in a day.' },
    { k:'conf',    n:'Overconfidence', w:0.8, d:'Sizing up after a run of wins and jumping straight back in after a big win.' }
  ];
  var BANDS = [
    { min:80, n:'Composed',  tone:'good' },
    { min:65, n:'Steady',    tone:'good' },
    { min:50, n:'Reactive',  tone:'warn' },
    { min:35, n:'Emotional', tone:'bad'  },
    { min:0,  n:'On tilt',   tone:'bad'  }
  ];
  var HALF_LIFE = 50;

  /* ── primitives ─────────────────────────────────────────────────────── */
  function S(v){ return v == null ? '' : String(v).trim(); }
  function N(v){ if (v == null || v === '') return NaN; var n = parseFloat(String(v).replace(/[^0-9.\-eE]/g, '')); return isFinite(n) ? n : NaN; }
  function pos(v){ return isFinite(v) && v > 0; }
  function esc(s){ return S(s).replace(/[&<>"']/g, function(c){ return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]; }); }
  function ts(v){
    if (v == null || v === '') return 0;
    if (window.etwExecParseTs) { try { return window.etwExecParseTs(v) || 0; } catch(e){} }
    if (typeof v === 'number') return v > 1e11 ? v : v * 1000;
    if (v.toMillis) return v.toMillis(); if (v.seconds) return v.seconds * 1000;
    var p = Date.parse(v); return isFinite(p) ? p : 0;
  }
  function median(a){ a = a.filter(function(x){ return isFinite(x); }).sort(function(x, y){ return x - y; }); if (!a.length) return NaN; var m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; }
  function money(v){
    if (typeof window.money === 'function') { try { return window.money(v); } catch(e){} }
    return (v >= 0 ? '+$' : '-$') + Math.abs(v).toFixed(2);
  }
  function moneyAbs(v){ return money(Math.abs(v)).replace(/^\+/, ''); }
  function r1(v){ return (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, ''); }
  function dur(m){
    if (!(m > 0)) return '—';
    if (m < 1) return Math.max(1, Math.round(m * 60)) + 's';
    if (m < 60) return Math.round(m) + 'm';
    if (m < 1440) { var h = Math.floor(m / 60), mm = Math.round(m % 60); return h + 'h' + (mm ? ' ' + mm + 'm' : ''); }
    var d = Math.floor(m / 1440), hh = Math.round((m % 1440) / 60); return d + 'd' + (hh ? ' ' + hh + 'h' : '');
  }
  function dayKey(ms){ return localDay(ms); }
  function shortDate(ms){ try { return new Date(ms).toLocaleDateString(undefined, { day:'numeric', month:'short' }); } catch(e){ return ''; } }
  function pnlOf(t){ var n = parseFloat(String(t && t.pnl != null ? t.pnl : 0).replace(/[$,]/g, '')); return isFinite(n) ? n : 0; }
  function resOf(t){
    var raw = S(t.result).toUpperCase();
    if (raw.indexOf('WIN') > -1 || raw.indexOf('PROFIT') > -1) return 'WIN';
    if (raw.indexOf('LOSS') > -1 || raw.indexOf('LOSE') > -1) return 'LOSS';
    if (raw.indexOf('BREAK') > -1 || raw === 'BE') return 'BE';
    if (raw.indexOf('OPEN') > -1 || raw.indexOf('PENDING') > -1 || raw.indexOf('PARTIAL') > -1) return 'OPEN';
    var p = pnlOf(t); return p > 0 ? 'WIN' : p < 0 ? 'LOSS' : (raw ? 'BE' : 'OPEN');
  }
  function bandOf(score){ for (var i = 0; i < BANDS.length; i++) if (score >= BANDS[i].min) return BANDS[i]; return BANDS[BANDS.length - 1]; }
  function toneOf(score){ return score >= 75 ? 'good' : score >= 50 ? 'warn' : 'bad'; }
  function toneVar(t){ return t === 'good' ? 'var(--psy-good)' : t === 'warn' ? 'var(--psy-warn)' : 'var(--psy-bad)'; }
  function toneWord(score){ return score >= 75 ? 'In control' : score >= 50 ? 'Watch' : 'Leaking'; }

  // Trades the broker sent us (live sync, EA, cTrader Open API, broker / MT5
  // report imports). Hand-typed, AI-drafted and demo trades are left out.
  function isSynced(t){
    var src = S(t.source).toLowerCase(), ex = S(t.execSource).toLowerCase();
    if (/^(demo|manual|chat|etw-ai|ai-draft|pb|mo)$/.test(src) || String(t.id || '').indexOf('demo-') === 0) return false;
    return /mt[45]|metatrader|ctrader|broker|mt5_html_import|file_import/.test(src) || /^(mt[45]|ctrader|mt5-report|file-import)$/.test(ex);
  }

  /* ── 1. one record per closed trade, from execution fields only ─────── */
  function build(t){
    var res = resOf(t); if (res === 'OPEN') return null;
    var L = /buy|long/i.test(S(t.direction)), dir = L ? 1 : -1;
    var e = N(t.entry != null && t.entry !== '' ? t.entry : t.entryPrice);
    var x = N(t.closePrice != null && t.closePrice !== '' ? t.closePrice : (t.exitPrice != null && t.exitPrice !== '' ? t.exitPrice : t.exit));
    var openSl = N(t.openSl), sl = pos(openSl) ? openSl : N(t.sl), closeSl = N(t.closeSl), tp = N(t.tp);
    var lot = N(t.lot != null && t.lot !== '' ? t.lot : (t.volume != null ? t.volume : t.lots));
    var hold = 0; try { hold = window.etwHoldMinutes ? window.etwHoldMinutes(t) : 0; } catch(er){}
    var o = ts(t.openTime) || ts(t.entryTime) || ts(t.tradeDate) || ts(t.date) || ts(t.createdAt);
    var c = ts(t.closeTime) || ts(t.exitTime) || (hold > 0 && o ? o + hold * 60000 : 0);
    if (!o && c) o = hold > 0 ? c - hold * 60000 : c;
    if (!c) c = o;
    if (!hold && o && c > o) hold = (c - o) / 60000;
    var p = pnlOf(t);
    var risk = pos(e) && pos(sl) && (e - sl) * dir > 0 ? Math.abs(e - sl) : 0;
    var realR = risk && pos(x) ? (x - e) * dir / risk : null;
    var plannedRR = risk && pos(tp) && (tp - e) * dir > 0 ? (tp - e) * dir / risk : null;
    var tpProg = pos(tp) && pos(e) && pos(x) && (tp - e) * dir > 0 ? (x - e) * dir / ((tp - e) * dir) : null;
    var dpu = pos(e) && pos(x) && x !== e && p ? p / ((x - e) * dir) : null;
    var riskUsd = risk && dpu && dpu > 0 ? dpu * risk : null;
    var cr = S(t.closeReason).toUpperCase(), how = '';
    if (/SL|STOP/.test(cr)) how = 'sl'; else if (/TP|TAKE/.test(cr)) how = 'tp'; else if (/SO|MARGIN/.test(cr)) how = 'so'; else if (cr) how = 'manual';
    if (!how && risk && pos(x) && Math.abs(x - sl) <= risk * 0.1) how = 'sl';
    if (!how && pos(tp) && pos(x) && pos(e) && Math.abs(x - tp) <= Math.abs(tp - e) * 0.05) how = 'tp';
    var mg = t.mgmt && typeof t.mgmt === 'object' ? t.mgmt : null;
    // the broker's record of the stop's moves when there is one; else stop at entry vs at the close
    var widened = mg ? !!mg.slWidened : (pos(openSl) && pos(closeSl) && pos(e) && (e - openSl) * dir > 0 && (e - closeSl) * dir > (e - openSl) * dir * 1.05);
    var exc = null;
    try { var r = window.etwExcursion && window.etwExcursion.get ? window.etwExcursion.get(t) : null; if (r && !r.err && !r.live) exc = r; } catch(er){}
    return { t:t, id:t.id, sym:S(t.pair || t.symbol).toUpperCase() || '—', L:L, res:res, pnl:p, e:e, x:x, sl:sl, tp:tp, lot:pos(lot) ? lot : null,
      o:o, c:c, hold:hold, risk:risk, realR:realR, plannedRR:plannedRR, tpProg:tpProg, riskUsd:riskUsd, how:how,
      slNone:S(t.slStatus).toUpperCase() === 'NONE', widened:widened, exc:exc, flags:[], f:{},
      acct:S(t.accountId) || '__default', pid:S(t.positionId), mg:mg };
  }
  // One position closed in several pieces (partial closes) is one decision: the pieces share the
  // position id (or symbol, side and open time to the second). Merge them into one record — summed
  // P&L and size, volume-weighted exit, last close — so they are not read as separate trades.
  function mergePartials(M){
    var groups = {}, order = [];
    M.forEach(function(m){
      var k = m.acct + '|' + (m.pid ? 'p' + m.pid : 's' + m.sym + (m.L ? 'L' : 'S') + Math.round(m.o / 1000));
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(m);
    });
    var out = [];
    order.forEach(function(k){
      var g = groups[k];
      if (g.length === 1) { out.push(g[0]); return; }
      g.sort(function(a, b){ return a.c - b.c; });
      var last = g[g.length - 1], lots = 0, wx = 0, pnl = 0, ids = [];
      g.forEach(function(m){ pnl += m.pnl; ids.push(m.id); if (m.lot && pos(m.x)) { lots += m.lot; wx += m.x * m.lot; } });
      var t2 = Object.assign({}, last.t, { pnl:pnl, result:'', lot: lots || last.lot, closePrice: lots ? wx / lots : last.x, closeTime: last.t.closeTime });
      g.forEach(function(m){ if (m.mg && !t2.mgmt) t2.mgmt = m.mg; });
      var r = build(t2); if (!r) { out.push(last); return; }
      r.t = last.t; r.id = last.id; r.ids = ids; r.pieces = g.length; r.o = Math.min.apply(null, g.map(function(m){ return m.o; }));
      out.push(r);
    });
    return out;
  }

  /* ── 2. the trader's own baselines ──────────────────────────────────── */
  function baselines(M){
    var B = { lotSym:{}, nSym:{} }, bySym = {};
    M.forEach(function(m){ if (m.lot) { (bySym[m.sym] = bySym[m.sym] || []).push(m.lot); } });
    Object.keys(bySym).forEach(function(k){ B.lotSym[k] = median(bySym[k]); B.nSym[k] = bySym[k].length; });
    B.lot = median(M.map(function(m){ return m.lot; }).filter(Boolean));
    B.riskUsd = median(M.map(function(m){ return m.riskUsd; }).filter(pos));
    B.nRisk = M.filter(function(m){ return pos(m.riskUsd); }).length;
    var W = M.filter(function(m){ return m.res === 'WIN'; }), Lo = M.filter(function(m){ return m.res === 'LOSS'; });
    B.nWin = W.length; B.nLoss = Lo.length;
    B.winHold = median(W.map(function(m){ return m.hold; }).filter(pos));
    B.lossHold = median(Lo.map(function(m){ return m.hold; }).filter(pos));
    B.hold = median(M.map(function(m){ return m.hold; }).filter(pos));
    B.winPnl = median(W.map(function(m){ return m.pnl; }));
    B.lossAbs = median(Lo.map(function(m){ return Math.abs(m.pnl); }));
    B.rr = median(M.map(function(m){ return m.plannedRR; }).filter(pos));
    // gaps and daily counts within each account (trades on two accounts are not one sequence)
    var gaps = [], lastBy = {}; M.forEach(function(m){ var p = lastBy[m.acct]; if (p) { var g = (m.o - p.c) / 60000; if (g >= 0 && g < 7 * 1440) gaps.push(g); } lastBy[m.acct] = m; });
    B.gap = median(gaps);
    var perDay = {}; M.forEach(function(m){ var k = m.acct + '|' + dayKey(m.o); perDay[k] = (perDay[k] || 0) + 1; });
    B.perDay = median(Object.keys(perDay).map(function(k){ return perDay[k]; }));
    B.acct = 0; try { B.acct = Number(window.getAcctSize && window.getAcctSize()) || 0; } catch(e){}
    return B;
  }

  /* ── 3. behaviour detectors ─────────────────────────────────────────── */
  function flag(m, e, w, label, why){
    m.flags.push({ e:e, w:w, label:label, why:why });
    m.f[e] = Math.min(1, Math.max(m.f[e] || 0, w));
  }
  function detect(M, B){
    var revWin = Math.min(30, Math.max(5, isFinite(B.gap) ? B.gap * 0.35 : 15));
    var dayCount = {}, dayLossRun = {}, winRunBy = {}, prevBy = {};
    M.forEach(function(m, i){
      // the trade before this one ON THE SAME ACCOUNT
      var prev = prevBy[m.acct] || null, winRun = winRunBy[m.acct] || 0;
      var gap = prev ? (m.o - prev.c) / 60000 : NaN;
      var dk = m.acct + '|' + dayKey(m.o); dayCount[dk] = (dayCount[dk] || 0) + 1;
      var lossRunToday = dayLossRun[dk] || 0;
      var sameDay = prev && (prev.acct + '|' + dayKey(prev.o)) === dk;
      var symLot = B.lotSym[m.sym], symN = B.nSym[m.sym] || 0;
      var ex = m.exc, U = ex ? (ex.risk || ex.atr) : null;

      /* FEAR */
      var leftOn = ex && (m.res === 'WIN' || m.res === 'BE') && ex.after && ex.after.favU >= 1 && ex.after.firstHit !== 'sl';
      if (m.res === 'WIN' && m.how !== 'tp') {
        var early = null;
        if (m.tpProg != null && m.tpProg < 0.5 && (m.plannedRR == null || m.plannedRR >= 1)) early = 'banked ' + Math.round(Math.max(0, m.tpProg) * 100) + '% of the move to target';
        else if (m.tpProg == null && m.realR != null && m.realR < 0.5 && B.rr >= 1.5) early = 'closed at +' + r1(m.realR) + 'R — you usually plan ' + r1(B.rr) + 'R';
        else if (pos(m.hold) && B.winHold > 0 && B.nWin >= 5 && m.hold < B.winHold * 0.3 && m.pnl < B.winPnl * 0.5) early = 'held ' + dur(m.hold) + ' vs your usual ' + dur(B.winHold) + ' on winners';
        if (early || leftOn) flag(m, 'fear', leftOn && early ? 1 : leftOn ? 0.9 : 0.8, 'Closed a winner early', (early || 'took profit') + (leftOn ? ' · price ran +' + r1(ex.after.favU) + 'R more after you got out' : ''));
      } else if (leftOn) flag(m, 'fear', 0.8, 'Exited before the move', 'price ran +' + r1(ex.after.favU) + 'R further after you got out');
      if (m.res === 'LOSS' && m.how !== 'sl' && m.realR != null && m.realR > -0.35 && pos(m.hold) && m.hold < Math.max(2, (B.lossHold || 0) * 0.25))
        flag(m, 'fear', 0.6, 'Bailed out before the stop', 'cut at ' + r1(m.realR) + 'R after ' + dur(m.hold) + ' — the stop was never tested');
      if (prev && prev.res === 'LOSS' && sameDay && m.lot && prev.lot && m.lot < prev.lot * 0.6)
        flag(m, 'fear', 0.5, 'Shrank size after a loss', m.lot + ' lots vs ' + prev.lot + ' on the losing trade before');

      /* GREED */
      if (m.res === 'WIN' && pos(m.hold) && B.winHold > 0 && B.nWin >= 5 && m.hold > B.winHold * 3) {
        var cap = ex && ex.capture != null ? ex.capture : null;
        flag(m, 'greed', (cap != null && cap < 0.5) || (m.tpProg != null && m.tpProg < 1) ? 0.8 : 0.5, 'Overstayed a winner',
          'held ' + dur(m.hold) + ' vs your usual ' + dur(B.winHold) + (cap != null ? ' · kept ' + Math.round(Math.max(0, cap) * 100) + '% of the best point' : ''));
      }
      if ((m.res === 'LOSS' || m.res === 'BE') && ex && U && ex.mfe / U >= 1)
        flag(m, 'greed', 1, 'Gave back open profit', 'was +' + r1(ex.mfe / U) + 'R in profit, closed ' + (m.res === 'BE' ? 'at breakeven' : 'at a loss'));
      else if ((m.res === 'LOSS' || m.res === 'BE') && !ex && m.plannedRR >= 3 && pos(m.hold) && B.hold > 0 && m.hold > B.hold * 2.5)
        flag(m, 'greed', 0.6, 'Held out for a big target', 'aimed for ' + r1(m.plannedRR) + 'R, held ' + dur(m.hold) + ', closed ' + (m.res === 'BE' ? 'flat' : 'red'));
      if (m.plannedRR != null && m.plannedRR >= Math.max(4, (B.rr || 0) * 2))
        flag(m, 'greed', m.how === 'tp' ? 0.3 : 0.7, 'Target far beyond your norm', r1(m.plannedRR) + 'R target vs your usual ' + (B.rr > 0 ? r1(B.rr) + 'R' : 'R:R'));

      /* REVENGE */
      if (prev && prev.res === 'LOSS' && isFinite(gap) && gap >= 0 && gap <= revWin) {
        var w = 0.8, bits = [];
        if (prev.sym === m.sym) { w += 0.2; bits.push('same market'); }
        if (m.lot && prev.lot && m.lot >= prev.lot * 1.25) { w += 0.2; bits.push('bigger size'); }
        flag(m, 'revenge', w, 'Re-entered right after a loss', 'opened ' + dur(Math.max(gap, 0.02)) + ' after a ' + moneyAbs(prev.pnl) + ' loss' + (bits.length ? ' · ' + bits.join(', ') : ''));
      }
      if (prev && prev.res === 'LOSS' && sameDay && m.lot && prev.lot && m.lot >= prev.lot * 1.4)
        flag(m, 'revenge', 0.8, 'Sized up after a loss', r1(m.lot / prev.lot) + '× the size of the losing trade before');
      if (lossRunToday >= 2)
        flag(m, 'revenge', Math.min(1, 0.4 + lossRunToday * 0.15), 'Kept trading through a losing streak', 'trade taken after ' + lossRunToday + ' losses in a row today');

      /* OVERRISKING */
      var acctPct = B.acct > 0 && pos(m.riskUsd) ? m.riskUsd / B.acct * 100 : null;
      if (pos(m.riskUsd) && B.riskUsd > 0 && B.nRisk >= 5 && m.riskUsd > B.riskUsd * 1.8)
        flag(m, 'risk', 1, 'Risked far more than usual', 'about ' + moneyAbs(m.riskUsd) + ' at risk — ' + r1(m.riskUsd / B.riskUsd) + '× your usual' + (acctPct ? ' (' + r1(acctPct) + '% of the account)' : ''));
      else if (acctPct != null && acctPct > 2)
        flag(m, 'risk', 0.8, 'Risk above 2% of the account', 'about ' + r1(acctPct) + '% of the account on one trade');
      else if (!pos(m.riskUsd) && m.lot && symLot > 0 && symN >= 5 && m.lot > symLot * 1.8)
        flag(m, 'risk', 0.8, 'Oversized position', m.lot + ' lots on ' + m.sym + ' — ' + r1(m.lot / symLot) + '× your usual');
      if (m.slNone) flag(m, 'risk', 1, 'No stop loss', 'the position was open with no stop on it');
      if (m.widened) flag(m, 'risk', 1, 'Stop moved further away', 'stop widened against the trade instead of being respected');
      // what the broker recorded about the trade's handling (SL / TP moves, adds)
      var mg = m.mg || {};
      if (mg.slRemoved) flag(m, 'risk', 1, 'Stop removed', 'the stop was taken off while the trade was open');
      if (mg.slAddedLate) flag(m, 'risk', 0.6, 'Stop added late', 'opened with no stop; one was added minutes later');
      if (mg.addedToLoser) { flag(m, 'revenge', 0.8, 'Added to a losing position', 'bought more as price went against the trade'); flag(m, 'risk', 0.8, 'Added to a losing position', 'more size on a trade that was already losing'); }
      if (mg.tpPulled && m.res === 'WIN') flag(m, 'fear', 0.7, 'Pulled the target in', 'moved the take profit closer to the entry before it was reached');
      if ((mg.tpExtended || mg.tpRemoved) && m.res !== 'WIN') flag(m, 'greed', 0.8, mg.tpRemoved ? 'Removed the target' : 'Pushed the target away', (mg.tpRemoved ? 'took the take profit off' : 'moved the take profit further out') + ' — the trade then closed ' + (m.res === 'BE' ? 'flat' : 'red'));
      if (m.res === 'LOSS' && B.nLoss >= 5 && B.lossAbs > 0 && Math.abs(m.pnl) > B.lossAbs * 2.5)
        flag(m, 'risk', 0.8, 'Outsized loss', moneyAbs(m.pnl) + ' — ' + r1(Math.abs(m.pnl) / B.lossAbs) + '× your average loss');

      /* FOMO & IMPULSE */
      for (var j = i - 1; j >= 0 && j >= i - 6; j--) {
        var q = M[j], dm = (m.o - q.o) / 60000;
        if (dm > 3) break;
        if (q.acct !== m.acct) continue;
        if (q.sym === m.sym && q.L === m.L && dm >= 0 && q.c > m.o) { flag(m, 'fomo', 0.7, 'Piled into the same market', 'another ' + (m.L ? 'buy' : 'sell') + ' on ' + m.sym + ' ' + dur(Math.max(dm, 0.02)) + ' after the last entry'); break; }
      }
      var cap2 = Math.max(5, Math.round((B.perDay || 0) * 2));
      if (dayCount[dk] > cap2) flag(m, 'fomo', 0.6, 'Overtrading', 'trade #' + dayCount[dk] + ' of the day — you usually take ' + Math.max(1, Math.round(B.perDay || 1)));

      /* OVERCONFIDENCE */
      if (winRun >= 2 && m.lot && (symLot || B.lot) > 0 && m.lot >= (symLot || B.lot) * 1.4)
        flag(m, 'conf', 0.8, 'Sized up after a win streak', r1(m.lot / (symLot || B.lot)) + '× your usual size after ' + winRun + ' wins in a row');
      if (prev && prev.res === 'WIN' && B.winPnl > 0 && prev.pnl > B.winPnl * 2 && isFinite(gap) && gap >= 0 && gap <= 10)
        flag(m, 'conf', 0.6, 'Straight back in after a big win', 'opened ' + dur(Math.max(gap, 0.02)) + ' after a ' + moneyAbs(prev.pnl) + ' win');

      // running state for the next trade on this account
      if (m.res === 'LOSS') dayLossRun[dk] = lossRunToday + 1; else if (m.res === 'WIN') dayLossRun[dk] = 0;
      winRunBy[m.acct] = m.res === 'WIN' ? winRun + 1 : m.res === 'LOSS' ? 0 : winRun;
      prevBy[m.acct] = m;
    });
  }

  /* ── 4. scores ──────────────────────────────────────────────────────── */
  function scoreSet(list, weighted){
    var n = list.length, out = {}, wsum = 0;
    var wts = list.map(function(m, i){ return weighted ? Math.pow(0.5, (n - 1 - i) / HALF_LIFE) : 1; });
    wts.forEach(function(w){ wsum += w; });
    DIMS.forEach(function(D){
      var acc = 0; list.forEach(function(m, i){ acc += wts[i] * (m.f[D.k] || 0); });
      var rate = wsum ? acc / wsum : 0;
      out[D.k] = Math.max(0, Math.min(100, Math.round(100 - rate * 180)));
    });
    var num = 0, den = 0; DIMS.forEach(function(D){ num += out[D.k] * D.w; den += D.w; });
    out.index = den ? Math.round(num / den) : 0;
    return out;
  }

  function analyse(src){
    var all = (src || []).filter(function(t){ return t && !t.loadingPlaceholder; });
    var synced = all.filter(isSynced);
    var base = synced, fallback = false;
    if (synced.length < 5) { base = all; fallback = true; }
    var M = mergePartials(base.map(build).filter(Boolean).filter(function(m){ return m.o > 0; }));
    M.sort(function(a, b){ return a.o - b.o || a.c - b.c; });
    if (!M.length) return { M:M, synced:synced.length, total:all.length, fallback:fallback };
    var B = baselines(M);
    detect(M, B);
    var sc = scoreSet(M, true);
    var half = Math.min(25, Math.floor(M.length / 2));
    var recent = half >= 5 ? scoreSet(M.slice(-half), false) : null, before = half >= 5 ? scoreSet(M.slice(-half * 2, -half), false) : null;
    return { M:M, B:B, sc:sc, recent:recent, before:before, synced:synced.length, total:all.length, fallback:fallback,
      excN:M.filter(function(m){ return m.exc; }).length };
  }
  module.exports = { analyse: analyse, scoreSet: scoreSet, bandOf: bandOf, DIMS: DIMS, BANDS: BANDS,
    setTimeZone: function (tz) { TZ = tz || 'UTC'; } };
})();
