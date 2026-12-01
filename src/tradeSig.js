// ══════════════════════════════════════════════════════════════════
//  Trade signatures: proof that a trade was written by THIS server's
//  broker sync, not typed into Firestore by hand.
//
//  Every trade the sync engines store (store.writeTrades: MT5 EA, hosted MT5,
//  MetaApi, cTrader Open API, IBKR, Bybit, TradeLocker, DXtrade) gets
//      vSig = HMAC(serverKey, docId | uid | source | pnl)
//  The Verified Track Record only counts synced trades whose vSig checks out.
//  A browser can copy a vSig, but not mint one: it is bound to the document id,
//  the owner and the P&L, so a copied, moved or edited trade fails the check.
//
//  The key is derived from a secret the server already has. Keep that secret
//  stable: changing it makes existing signatures stop matching (then run the
//  one-time backfill again from the admin route).
// ══════════════════════════════════════════════════════════════════
'use strict';
const crypto = require('crypto');

let KEY = null, KEY_FROM = '';
function key() {
  if (KEY) return KEY;
  const pick = [['TRACK_SIG_KEY', process.env.TRACK_SIG_KEY], ['MT5_CRED_KEY', process.env.MT5_CRED_KEY],
                ['FIREBASE_SERVICE_ACCOUNT', process.env.FIREBASE_SERVICE_ACCOUNT]].find((x) => x[1] && String(x[1]).trim());
  if (!pick) throw new Error('No server secret available to sign trades.');
  KEY_FROM = pick[0];
  KEY = crypto.createHash('sha256').update('etw-track-sig-v1|' + String(pick[1]).trim()).digest();
  return KEY;
}
function keySource() { try { key(); } catch (e) { return ''; } return KEY_FROM; }

function amount(v) {
  const n = typeof v === 'number' ? v : parseFloat(String(v == null ? '' : v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? (Math.round(n * 100) / 100).toFixed(2) : 'x';
}
function sign(docId, t) {
  const msg = [String(docId), String(t.uid || ''), String(t.source || '').trim().toLowerCase(), amount(t.pnl)].join('|');
  return 'v1.' + crypto.createHmac('sha256', key()).update(msg).digest('base64url');
}
function verify(docId, t) {
  if (!t || typeof t.vSig !== 'string' || !t.vSig.startsWith('v1.')) return false;
  try {
    const want = Buffer.from(sign(docId, t)), got = Buffer.from(t.vSig);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  } catch (e) { return false; }
}

module.exports = { sign, verify, keySource };
