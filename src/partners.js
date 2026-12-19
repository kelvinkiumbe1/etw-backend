'use strict';
// ══════════════════════════════════════════════════════════════════════════
//  ETW PARTNER PROGRAM
// ══════════════════════════════════════════════════════════════════════════
// Partners send traders to ETW Journal with a code. A trader who enters a
// verified code on the payment page buys one period of a plan at the partner
// price (Essential $5, Pro $12, Ultra $33 for a month; 3 and 12 months carry the
// same monthly saving) as a ONE-TIME Gumroad product: it never renews, so the
// partner price never repeats on its own. Afterwards the trader continues on the
// normal auto-renewing memberships at the standard price, unless they enter a
// valid code again. The partner earns a commission figure (Essential $1.50,
// Pro $3, Ultra $6) once per trader they bring, on that trader's first paid
// partner-price purchase. Commission figures are not money: the partner asks for a
// withdrawal (minimum $45), the owner reviews it, sends the funds and marks it
// paid from the admin page.
//
// Trust model — everything that decides money happens here, never in a browser:
//  · A code works only once this server says so: the default code is created by
//    the server for an approved partner; a customised code waits for the owner.
//  · The trader's code is checked and stored server-side at checkout
//    (partnerIntents/{uid}); the browser only receives the product URL.
//  · A commission is written only from settleGumroadSale(), i.e. after the sale
//    was re-fetched from Gumroad under our token, is unrefunded, and unlocked
//    access for a real account. Free trials never reach it. A refund or
//    chargeback reverses it. One commission per Gumroad sale id (idempotent).
//  · A partner never earns on their own purchase, and earns once per trader.
//  · A code can't be used while the trader has an active paid plan: a one-time
//    purchase would replace that plan (and could cut an auto-renewing one short).
//  · Balances move only inside Firestore transactions, so two withdrawal
//    requests at once cannot spend the same dollars.
// All partner collections are server-only (firestore.rules ends in deny-all).

const crypto = require('crypto');

const COL = {
  partners: 'partners',
  codes: 'partnerCodes',
  intents: 'partnerIntents',
  pairs: 'partnerPairs',          // {partnerUid}__{traderUid}: this partner already earned from this trader
  commissions: 'partnerCommissions',
  withdrawals: 'partnerWithdrawals',
  unattributed: 'partnerUnattributed',
  counters: 'partnerCounters',
};

// The partner-price Gumroad products: ONE-TIME purchases (not memberships), one
// per plan and period, so a product pins its own period (a sale can never be read
// as a longer one) and nothing renews at the partner price.
// Permalinks and ids are public. Extra keys: PARTNER_PRODUCT_<PLAN>_<CYCLE>.
const G = 'https://vincento40.gumroad.com/l/';
const RAW = {
  essential: { commissionCents: 150, cycles: {
    monthly:   ['irmpfs',  'NPEN5JegEXdiMV85UWYCxg==', 500,   700],
    quarterly: ['iohudl',  '4FOTaTvG9LApXGiJawAZTw==', 1300,  1900],
    yearly:    ['hkcflm',  'iTwQB7v9suMjuT5JWAwX9Q==', 4600,  7000] } },
  pro: { commissionCents: 300, cycles: {
    monthly:   ['zoypogf', 'ux7rTYwv2s6fA36KIBX3xQ==', 1200,  1500],
    quarterly: ['teqybi',  'qOvL8ClXMBeOBT-YAYemPA==', 3400,  4300],
    yearly:    ['jpvjwe',  'JKKzCzTyZQ6uPJjJd7oflw==', 11400, 15000] } },
  ultra: { commissionCents: 600, cycles: {
    monthly:   ['scdjzz',  'oZcTqTaTYw7rTe7-rvS85A==', 3300,  3900],
    quarterly: ['uzbmji',  'Ynk_bli6iW2xbjAyxvVeXw==', 8100,  9900],
    yearly:    ['ywdsn',   'YCt1XRhsW5Noh_OJYR-H1g==', 27700, 34900] } },
};
const CYCLES = ['monthly', 'quarterly', 'yearly'];
const PRODUCTS = {};
Object.keys(RAW).forEach((plan) => {
  PRODUCTS[plan] = { commissionCents: RAW[plan].commissionCents, cycles: {} };
  CYCLES.forEach((cy) => {
    const [permalink, id, priceCents, listCents] = RAW[plan].cycles[cy];
    const extra = String(process.env['PARTNER_PRODUCT_' + plan.toUpperCase() + '_' + cy.toUpperCase()] || '').split(',');
    PRODUCTS[plan].cycles[cy] = { keys: [permalink, id].concat(extra), url: G + permalink, priceCents, listCents };
  });
});
const MIN_WITHDRAW_CENTS = 4500;
const INTENT_TTL_MS = 3 * 24 * 3600 * 1000;      // checkout → first charge
const MAX_CUSTOM_CODES = 3;
const MAX_METHODS = 5;
const RESERVED = /^(ETW|ETWIZ|ETWJOURNAL|ADMIN|STAFF|SUPPORT|OFFICIAL|FREE|TEST|GUMROAD|REFUND)/;
const ADMIN_EMAIL = () => String(process.env.PARTNER_ADMIN_EMAIL || 'supportetwjournal@gmail.com').trim();
const PORTAL = () => String(process.env.PARTNER_PORTAL_URL || 'https://etwiz.space/partners').trim();
const APP = 'https://etwiz.space';

const norm = (k) => String(k || '').trim().toLowerCase();
const PRODUCT_KEYS = {};
Object.keys(PRODUCTS).forEach((plan) => CYCLES.forEach((cycle) =>
  PRODUCTS[plan].cycles[cycle].keys.map(norm).filter(Boolean).forEach((k) => { PRODUCT_KEYS[k] = { plan, cycle }; })));
// Which partner product (if any) a verified Gumroad sale is for: { plan, cycle } or null.
function partnerPlanOf(sale) {
  const keys = [sale && sale.product_id, sale && sale.product_permalink, sale && sale.permalink].filter(Boolean).map(norm);
  for (const k of keys) if (PRODUCT_KEYS[k]) return PRODUCT_KEYS[k];
  return null;
}
// For src/gumroad.js: each partner product unlocks the same plan and period as its full-price twin.
function productKeysFor(plan, cycle) {
  const c = PRODUCTS[plan] && PRODUCTS[plan].cycles[cycle || 'monthly'];
  return (c ? c.keys : []).map(norm).filter(Boolean);
}
const planTable = (withCommission) => Object.fromEntries(Object.keys(PRODUCTS).map((k) => [k, Object.assign(
  withCommission ? { commissionCents: PRODUCTS[k].commissionCents } : {},
  { cycles: Object.fromEntries(CYCLES.map((cy) => [cy, { priceCents: PRODUCTS[k].cycles[cy].priceCents, listCents: PRODUCTS[k].cycles[cy].listCents }])) })]));

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max || 200);
const now = () => Date.now();
const usd = (c) => '$' + (Math.round(Number(c) || 0) / 100).toFixed(2);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// The same mailbox written differently (Gmail ignores dots and +tags) counts as the same person.
function sameMailbox(a, b) {
  const n = (e) => {
    e = String(e || '').trim().toLowerCase(); const i = e.lastIndexOf('@'); if (i < 1) return '';
    let u = e.slice(0, i), d = e.slice(i + 1); u = u.split('+')[0];
    if (d === 'googlemail.com') d = 'gmail.com';
    if (d === 'gmail.com') u = u.replace(/\./g, '');
    return u + '@' + d;
  };
  const x = n(a), y = n(b); return !!x && x === y;
}
function maskEmail(e) {
  e = String(e || ''); const i = e.indexOf('@'); if (i < 1) return '';
  const u = e.slice(0, i); return u.charAt(0) + '****' + (u.length > 1 ? u.charAt(u.length - 1) : '') + e.slice(i);
}
function normCode(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function codeProblem(c) {
  if (!/^[A-Z][A-Z0-9]{2,11}$/.test(c)) return 'Use 3 to 12 letters and numbers, starting with a letter.';
  if (RESERVED.test(c)) return 'That code is reserved. Pick another one.';
  return '';
}
function httpErr(status, msg, code) { const e = new Error(msg); e.status = status; if (code) e.code = code; return e; }

function mount(app, deps) {
  const { db, admin, requireAuth, requireAdmin, email, rl } = deps;
  const FV = admin.firestore.FieldValue;
  const lim = {
    write: rl(15 * 60 * 1000, 40, 'Too many requests. Please wait a few minutes.'),
    coupon: rl(60 * 1000, 20, 'Too many code checks. Please wait a minute.'),
    read: rl(60 * 1000, 60, 'Too many requests, please slow down.'),
    admin: rl(15 * 60 * 1000, 300, 'Too many admin requests. Please wait a few minutes.'),   // also slows guessing at the admin key
  };
  const send = (h) => (req, res) => Promise.resolve(h(req, res)).catch((e) => {
    const st = e.status || 500;
    if (st >= 500) console.error('[partners]', req.method, req.path, e.message);
    res.status(st).json({ error: st >= 500 ? 'Something went wrong. Please try again.' : e.message, code: e.code || undefined });
  });
  const mail = (to, subject, body) => {
    if (!to || !email || !email.configured || !email.configured()) return;
    const html = '<div style="font-family:Inter,Arial,sans-serif;font-size:14px;line-height:1.6;color:#1a1530;max-width:560px">'
      + body + '<p style="color:#6b6580;font-size:12px;margin-top:24px">ETW Journal Partners · <a href="' + PORTAL() + '">' + PORTAL().replace(/^https:\/\//, '') + '</a></p></div>';
    email.sendEmail({ to, subject, html }).catch((e) => console.warn('[partners] mail:', e.message));
  };
  const P = (uid) => db.collection(COL.partners).doc(uid);

  // ── read model ────────────────────────────────────────────────────────────
  function ledger(p) {
    const earned = Math.round(Number(p.earnedCents || 0)), locked = Math.round(Number(p.lockedCents || 0)), paid = Math.round(Number(p.paidCents || 0));
    return { earnedCents: earned, lockedCents: locked, paidCents: paid, availableCents: earned - locked - paid, reversedCents: Math.round(Number(p.reversedCents || 0)) };
  }
  function publicPartner(p) {
    if (!p) return null;
    return {
      uid: p.uid, email: p.email, name: p.name, country: p.country, phone: p.phone || '', brand: p.brand || '',
      audience: p.audience || '', channels: p.channels || [], links: p.links || [], why: p.why || '',
      status: p.status, note: p.status === 'rejected' || p.status === 'suspended' ? (p.note || '') : '',
      appliedAt: p.appliedAt || null, decidedAt: p.decidedAt || null, emailVerified: !!p.emailVerified,
      defaultCode: p.defaultCode || '', methods: (p.methods || []).map(publicMethod), ...ledger(p),
      sales: Number(p.salesCount || 0), customers: Number(p.customers || 0),
    };
  }
  function publicMethod(m) {
    if (!m) return null;
    if (m.type === 'usdt') return { id: m.id, type: 'usdt', label: m.label || '', network: m.network, address: m.address, addedAt: m.addedAt };
    return { id: m.id, type: 'ke_bank', label: m.label || '', bank: m.bank, branch: m.branch || '', accountName: m.accountName,
      accountNumber: m.accountNumber, swift: m.swift || '', addedAt: m.addedAt };
  }
  const docs = (snap) => snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const byAtDesc = (a, b) => Number(b.at || b.requestedAt || b.createdAt || 0) - Number(a.at || a.requestedAt || a.createdAt || 0);

  async function partnerView(uid) {
    const ps = await P(uid).get();
    if (!ps.exists) return { partner: null };
    const p = ps.data();
    const [codes, coms, wds] = await Promise.all([
      db.collection(COL.codes).where('uid', '==', uid).limit(50).get(),
      db.collection(COL.commissions).where('partnerUid', '==', uid).limit(1000).get(),
      db.collection(COL.withdrawals).where('uid', '==', uid).limit(200).get(),
    ]);
    const commissions = docs(coms).sort(byAtDesc).map((c) => ({
      id: c.id, at: c.at, plan: c.plan, cycle: c.cycle || 'monthly', kind: c.kind, code: c.code, buyer: c.buyerMask || '', orderCents: c.orderCents,
      commissionCents: c.commissionCents, status: c.status, reversedAt: c.reversedAt || null, reason: c.reverseReason || '',
    }));
    const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
    const thisMonthCents = commissions.filter((c) => c.status === 'approved' && c.at >= monthStart.getTime()).reduce((a, c) => a + c.commissionCents, 0);
    return {
      partner: publicPartner(p),
      codes: docs(codes).sort(byAtDesc).map((c) => ({ code: c.id, kind: c.kind, status: c.status, createdAt: c.createdAt, decidedAt: c.decidedAt || null,
        note: c.status === 'rejected' ? (c.note || '') : '', checkouts: Number(c.checkouts || 0), sales: Number(c.sales || 0), earnedCents: Number(c.earnedCents || 0) })),
      commissions: commissions.slice(0, 500),
      thisMonthCents,
      withdrawals: docs(wds).sort(byAtDesc).map(publicWithdrawal),
    };
  }
  function publicWithdrawal(w) {
    return { id: w.id, ref: w.ref, amountCents: w.amountCents, status: w.status, method: publicMethod(w.method), requestedAt: w.requestedAt,
      approvedAt: w.approvedAt || null, paidAt: w.paidAt || null, rejectedAt: w.rejectedAt || null, cancelledAt: w.cancelledAt || null,
      reference: w.status === 'paid' ? (w.reference || '') : '', note: w.note || '' };
  }
  const config = () => ({
    minWithdrawCents: MIN_WITHDRAW_CENTS,
    plans: planTable(true),
    portal: PORTAL(), app: APP,
  });

  // ── partner: who am I ─────────────────────────────────────────────────────
  app.get('/api/partner/me', lim.read, requireAuth, send(async (req, res) => {
    const v = await partnerView(req.uid);
    res.json(Object.assign(v, { config: config(), account: { email: req.token.email || '', name: req.token.name || '', emailVerified: !!req.token.email_verified } }));
  }));

  // ── partner: apply ────────────────────────────────────────────────────────
  app.post('/api/partner/apply', lim.write, requireAuth, send(async (req, res) => {
    const b = req.body || {};
    const name = str(b.name, 80), country = str(b.country, 60), phone = str(b.phone, 30), brand = str(b.brand, 80);
    const audience = str(b.audience, 300), why = str(b.why, 1200);
    const channels = (Array.isArray(b.channels) ? b.channels : []).map((c) => str(c, 40)).filter(Boolean).slice(0, 12);
    const links = (Array.isArray(b.links) ? b.links : []).map((l) => str(l, 200)).filter((l) => /^https?:\/\/[^\s]+\.[^\s]+/i.test(l)).slice(0, 6);
    if (name.length < 2) throw httpErr(400, 'Please enter your full name.');
    if (!country) throw httpErr(400, 'Please choose your country.');
    if (!channels.length) throw httpErr(400, 'Choose at least one way you will promote ETW Journal.');
    if (audience.length < 3) throw httpErr(400, 'Tell us about your audience.');
    if (why.length < 20) throw httpErr(400, 'Tell us a little more about how you will promote ETW Journal (20 characters or more).');
    if (b.agree !== true) throw httpErr(400, 'Please accept the partner terms.');
    const ref = P(req.uid), at = now();
    const out = await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      const cur = s.exists ? s.data() : null;
      if (cur && (cur.status === 'pending' || cur.status === 'approved')) throw httpErr(409, cur.status === 'approved' ? 'You are already an ETW partner.' : 'Your application is already under review.');
      if (cur && cur.status === 'suspended') throw httpErr(403, 'This partner account is suspended. Contact support.');
      const doc = {
        uid: req.uid, email: req.token.email || '', emailVerified: !!req.token.email_verified, name, country, phone, brand, audience, channels, links, why,
        status: 'pending', appliedAt: at, updatedAt: at, applications: FV.increment(1),
      };
      if (!cur) Object.assign(doc, { earnedCents: 0, lockedCents: 0, paidCents: 0, reversedCents: 0, salesCount: 0, customers: 0, methods: [], createdAt: at });
      tx.set(ref, doc, { merge: true });
      return doc;
    });
    mail(ADMIN_EMAIL(), 'New partner application: ' + name, '<p><b>' + esc(name) + '</b> (' + esc(out.email) + ', ' + esc(country) + ') applied to the ETW partner program.</p><p>Promotes via: '
      + esc(channels.join(', ')) + '<br>Audience: ' + esc(audience) + '</p><p><a href="' + APP + '/partners-admin">Review it in the partner admin</a></p>');
    mail(out.email, 'We received your ETW partner application', '<p>Hi ' + esc(name.split(' ')[0]) + ',</p><p>Thanks for applying to the ETW Journal partner program. We review every application by hand and will email you once it is decided. You can follow its status in your partner portal.</p><p><a href="' + PORTAL() + '">Open the partner portal</a></p>');
    res.json(await partnerView(req.uid));
  }));

  // ── partner: profile (name and country lock once approved) ────────────────
  app.post('/api/partner/profile', lim.write, requireAuth, send(async (req, res) => {
    const b = req.body || {}, ref = P(req.uid);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref); if (!s.exists) throw httpErr(404, 'Apply first.');
      const p = s.data(), u = { updatedAt: now() };
      if (b.phone != null) u.phone = str(b.phone, 30);
      if (b.brand != null) u.brand = str(b.brand, 80);
      if (b.audience != null) u.audience = str(b.audience, 300);
      if (Array.isArray(b.channels)) u.channels = b.channels.map((c) => str(c, 40)).filter(Boolean).slice(0, 12);
      if (Array.isArray(b.links)) u.links = b.links.map((l) => str(l, 200)).filter((l) => /^https?:\/\/[^\s]+\.[^\s]+/i.test(l)).slice(0, 6);
      if (p.status !== 'approved') { if (b.name != null && str(b.name, 80).length >= 2) u.name = str(b.name, 80); if (b.country != null && str(b.country, 60)) u.country = str(b.country, 60); }
      tx.set(ref, u, { merge: true });
    });
    res.json(await partnerView(req.uid));
  }));

  async function approvedPartner(uid) {
    const s = await P(uid).get();
    if (!s.exists) throw httpErr(404, 'Apply to the partner program first.');
    const p = s.data();
    if (p.status !== 'approved') throw httpErr(403, p.status === 'pending' ? 'Your application is still under review.' : 'Your partner account is not active.');
    return p;
  }

  // ── partner: codes ────────────────────────────────────────────────────────
  // The default code is made by the server, so it is verified the moment it exists.
  app.post('/api/partner/codes/default', lim.write, requireAuth, send(async (req, res) => {
    const p = await approvedPartner(req.uid);
    if (p.defaultCode) return res.json(await partnerView(req.uid));
    const base = (normCode(String(p.brand || '').split(/\s+/)[0]) || normCode(String(p.name || '').split(/\s+/)[0]) || 'TRADER').replace(/^[0-9]+/, '').slice(0, 8);
    const stem = (base.length >= 3 && !RESERVED.test(base)) ? base : 'TRADE' + base.slice(0, 3);
    for (let i = 0; i < 25; i++) {
      const code = stem + String(crypto.randomInt(i < 10 ? 10 : 100, i < 10 ? 100 : 1000));
      if (codeProblem(code)) continue;
      try {
        await db.runTransaction(async (tx) => {
          const cref = db.collection(COL.codes).doc(code), pref = P(req.uid);
          const [cs, ps] = await Promise.all([tx.get(cref), tx.get(pref)]);
          if (ps.data().defaultCode) return;
          if (cs.exists) throw httpErr(409, 'taken', 'taken');
          tx.set(cref, { uid: req.uid, kind: 'default', status: 'active', createdAt: now(), decidedAt: now(), decidedBy: 'server', checkouts: 0, sales: 0, earnedCents: 0 });
          tx.set(pref, { defaultCode: code, updatedAt: now() }, { merge: true });
        });
        return res.json(await partnerView(req.uid));
      } catch (e) { if (e.code !== 'taken') throw e; }
    }
    throw httpErr(503, 'Could not create a code right now. Please try again.');
  }));

  // A customised code waits for the owner's approval before the server accepts it.
  app.post('/api/partner/codes/custom', lim.write, requireAuth, send(async (req, res) => {
    const p = await approvedPartner(req.uid);
    const code = normCode(req.body && req.body.code);
    const bad = codeProblem(code); if (bad) throw httpErr(400, bad);
    const mine = docs(await db.collection(COL.codes).where('uid', '==', req.uid).limit(50).get());
    if (mine.filter((c) => c.kind === 'custom' && (c.status === 'pending' || c.status === 'active')).length >= MAX_CUSTOM_CODES)
      throw httpErr(400, 'You can have up to ' + MAX_CUSTOM_CODES + ' custom codes. Cancel a pending one first.');
    await db.runTransaction(async (tx) => {
      const cref = db.collection(COL.codes).doc(code), cs = await tx.get(cref);
      if (cs.exists) {
        const c = cs.data();
        if (!(c.uid === req.uid && c.status === 'rejected')) throw httpErr(409, 'That code is already taken. Try another one.');
      }
      tx.set(cref, { uid: req.uid, kind: 'custom', status: 'pending', createdAt: now(), decidedAt: null, note: '', checkouts: 0, sales: 0, earnedCents: 0 });
    });
    mail(ADMIN_EMAIL(), 'Partner code to review: ' + code, '<p><b>' + esc(p.name) + '</b> (' + esc(p.email) + ') asked for the code <b>' + esc(code) + '</b>.</p><p><a href="' + APP + '/partners-admin">Approve or reject it</a></p>');
    res.json(await partnerView(req.uid));
  }));

  app.post('/api/partner/codes/:code/cancel', lim.write, requireAuth, send(async (req, res) => {
    const code = normCode(req.params.code), cref = db.collection(COL.codes).doc(code);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(cref);
      if (!s.exists || s.data().uid !== req.uid) throw httpErr(404, 'Code not found.');
      if (s.data().status !== 'pending') throw httpErr(400, 'Only a code waiting for review can be cancelled.');
      tx.delete(cref);
    });
    res.json(await partnerView(req.uid));
  }));

  // ── partner: payout methods (USDT wallets, Kenyan bank accounts) ──────────
  const NETWORKS = { TRC20: /^T[1-9A-HJ-NP-Za-km-z]{33}$/, BEP20: /^0x[0-9a-fA-F]{40}$/, ERC20: /^0x[0-9a-fA-F]{40}$/ };
  // Money only moves for an account whose email is proven: a verified inbox is
  // where the "method added" and payout emails go.
  const needVerified = (req) => { if (!req.token.email_verified) throw httpErr(403, 'Verify your email address first. Open Settings to send the link again.', 'email_unverified'); };
  app.post('/api/partner/methods', lim.write, requireAuth, send(async (req, res) => {
    needVerified(req);
    const b = req.body || {}, ref = P(req.uid);
    let m;
    if (b.type === 'usdt') {
      const network = String(b.network || '').toUpperCase(), address = str(b.address, 80).replace(/\s+/g, '');
      if (!NETWORKS[network]) throw httpErr(400, 'Choose the USDT network: TRC20, BEP20 or ERC20.');
      if (!NETWORKS[network].test(address)) throw httpErr(400, network === 'TRC20' ? 'A TRC20 address starts with T and has 34 characters.' : 'A ' + network + ' address starts with 0x and has 42 characters.');
      m = { type: 'usdt', network, address };
    } else if (b.type === 'ke_bank') {
      const bank = str(b.bank, 60), branch = str(b.branch, 60), accountName = str(b.accountName, 80), accountNumber = str(b.accountNumber, 30).replace(/[\s-]/g, ''), swift = str(b.swift, 11).toUpperCase().replace(/\s/g, '');
      if (bank.length < 2) throw httpErr(400, 'Choose your bank.');
      if (accountName.length < 3) throw httpErr(400, 'Enter the name on the account.');
      if (!/^[0-9]{6,20}$/.test(accountNumber)) throw httpErr(400, 'The account number should be 6 to 20 digits.');
      if (swift && !/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(swift)) throw httpErr(400, 'That SWIFT code does not look right (8 or 11 characters).');
      m = { type: 'ke_bank', bank, branch, accountName, accountNumber, swift, country: 'KE' };
    } else throw httpErr(400, 'Add a USDT wallet or a Kenyan bank account.');
    m.label = str(b.label, 40); m.id = crypto.randomBytes(6).toString('hex'); m.addedAt = now();
    let p;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref); if (!s.exists) throw httpErr(404, 'Apply first.');
      p = s.data(); const list = Array.isArray(p.methods) ? p.methods.slice() : [];
      if (list.length >= MAX_METHODS) throw httpErr(400, 'You can save up to ' + MAX_METHODS + ' withdrawal methods.');
      list.push(m); tx.set(ref, { methods: list, updatedAt: now() }, { merge: true });
    });
    // A new payout destination is the one change an account thief would make.
    mail(p.email, 'A withdrawal method was added to your ETW partner account', '<p>A ' + (m.type === 'usdt' ? 'USDT (' + m.network + ') wallet ending ' + esc(m.address.slice(-6)) : esc(m.bank) + ' account ending ' + esc(m.accountNumber.slice(-4)))
      + ' was added to your partner account.</p><p>If this was not you, change your password and reply to this email right away.</p>');
    res.json(await partnerView(req.uid));
  }));
  app.post('/api/partner/methods/:id/remove', lim.write, requireAuth, send(async (req, res) => {
    const ref = P(req.uid), id = String(req.params.id || '');
    const open = docs(await db.collection(COL.withdrawals).where('uid', '==', req.uid).limit(200).get())
      .some((w) => (w.status === 'requested' || w.status === 'approved') && w.method && w.method.id === id);
    if (open) throw httpErr(400, 'This method is used by a withdrawal in progress.');
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref); if (!s.exists) throw httpErr(404, 'Apply first.');
      tx.set(ref, { methods: (s.data().methods || []).filter((m) => m.id !== id), updatedAt: now() }, { merge: true });
    });
    res.json(await partnerView(req.uid));
  }));

  // ── partner: withdrawals ──────────────────────────────────────────────────
  app.post('/api/partner/withdrawals', lim.write, requireAuth, send(async (req, res) => {
    needVerified(req);
    const b = req.body || {}, ref = P(req.uid);
    const amountCents = Math.round(Number(b.amountCents));
    if (!Number.isFinite(amountCents) || amountCents < MIN_WITHDRAW_CENTS) throw httpErr(400, 'The minimum withdrawal is ' + usd(MIN_WITHDRAW_CENTS) + '.');
    const open = docs(await db.collection(COL.withdrawals).where('uid', '==', req.uid).limit(200).get()).some((w) => w.status === 'requested' || w.status === 'approved');
    if (open) throw httpErr(409, 'You already have a withdrawal in progress. Wait until it is paid or cancel it.');
    const wref = db.collection(COL.withdrawals).doc(), cref = db.collection(COL.counters).doc('withdrawals');
    let p, w;
    await db.runTransaction(async (tx) => {
      const [s, cs] = await Promise.all([tx.get(ref), tx.get(cref)]);
      if (!s.exists) throw httpErr(404, 'Apply first.');
      p = s.data();
      if (p.status !== 'approved') throw httpErr(403, 'Your partner account is not active.');
      if (p.openWithdrawal) throw httpErr(409, 'You already have a withdrawal in progress. Wait until it is paid or cancel it.');
      const L = ledger(p);
      if (amountCents > L.availableCents) throw httpErr(400, 'You can withdraw up to ' + usd(Math.max(0, L.availableCents)) + '.');
      const m = (p.methods || []).find((x) => x.id === String(b.methodId || ''));
      if (!m) throw httpErr(400, 'Choose a withdrawal method.');
      const seq = (cs.exists ? Number(cs.data().seq || 0) : 0) + 1;
      w = { uid: req.uid, ref: 'PW-' + String(seq).padStart(5, '0'), amountCents, method: m, status: 'requested', requestedAt: now(),
        partnerName: p.name, partnerEmail: p.email };
      tx.set(cref, { seq }, { merge: true });
      tx.set(wref, w);
      tx.set(ref, { lockedCents: FV.increment(amountCents), openWithdrawal: wref.id, updatedAt: now() }, { merge: true });
    });
    mail(ADMIN_EMAIL(), 'Partner withdrawal request ' + w.ref + ': ' + usd(amountCents), '<p><b>' + esc(p.name) + '</b> (' + esc(p.email) + ') asked to withdraw <b>' + usd(amountCents) + '</b> to their '
      + (w.method.type === 'usdt' ? 'USDT ' + esc(w.method.network) + ' wallet' : esc(w.method.bank) + ' account') + '.</p><p><a href="' + APP + '/partners-admin">Review it in the partner admin</a></p>');
    res.json(await partnerView(req.uid));
  }));
  app.post('/api/partner/withdrawals/:id/cancel', lim.write, requireAuth, send(async (req, res) => {
    const wref = db.collection(COL.withdrawals).doc(String(req.params.id || '')), ref = P(req.uid);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(wref);
      if (!s.exists || s.data().uid !== req.uid) throw httpErr(404, 'Withdrawal not found.');
      if (s.data().status !== 'requested') throw httpErr(400, 'Only a request that has not been approved yet can be cancelled.');
      tx.set(wref, { status: 'cancelled', cancelledAt: now() }, { merge: true });
      tx.set(ref, { lockedCents: FV.increment(-s.data().amountCents), openWithdrawal: null, updatedAt: now() }, { merge: true });
    });
    res.json(await partnerView(req.uid));
  }));

  // ── traders: the coupon box on the payment page ───────────────────────────
  async function liveCode(code, buyerUid, buyerEmail) {
    code = normCode(code);
    if (!/^[A-Z][A-Z0-9]{2,11}$/.test(code)) throw httpErr(400, 'That code is not valid.');
    const cs = await db.collection(COL.codes).doc(code).get();
    if (!cs.exists || cs.data().status !== 'active') throw httpErr(404, 'That code is not valid.');
    const c = cs.data();
    if (c.uid === buyerUid) throw httpErr(400, 'You cannot use your own partner code.');
    const ps = await P(c.uid).get();
    if (!ps.exists || ps.data().status !== 'approved') throw httpErr(404, 'That code is not valid.');
    if (buyerEmail && sameMailbox(buyerEmail, ps.data().email)) throw httpErr(400, 'You cannot use your own partner code.');
    await noActivePaidPlan(buyerUid);
    return { code, partnerUid: c.uid, partner: ps.data() };
  }
  // A one-time partner purchase replaces the trader's current plan, so it is only
  // offered when they have no paid plan running (a free trial is fine).
  async function noActivePaidPlan(uid) {
    let c = {};
    try { c = (await admin.auth().getUser(uid)).customClaims || {}; } catch (e) { return; }
    if (c.subscribed && Number(c.expiresAt) > now() && c.trial !== 'full') {
      throw httpErr(409, 'Partner codes can be used when you have no paid plan running. Your current plan stays as it is; you can use a code after it ends.', 'plan_active');
    }
  }
  const offer = (code, p) => ({
    valid: true, code, partner: p.brand || String(p.name || '').split(' ')[0] || 'an ETW partner',
    plans: planTable(false),
  });
  app.get('/api/partner/coupon', lim.coupon, requireAuth, send(async (req, res) => {
    const r = await liveCode(req.query.code, req.uid, req.token.email);
    res.json(offer(r.code, r.partner));
  }));
  // Checkout with a code: re-checked here, remembered server-side, and only then
  // is the partner-price product handed out.
  app.post('/api/partner/checkout', lim.coupon, requireAuth, send(async (req, res) => {
    const plan = String((req.body && req.body.plan) || ''), cycle = String((req.body && req.body.cycle) || 'monthly');
    if (!PRODUCTS[plan] || !CYCLES.includes(cycle)) throw httpErr(400, 'Choose Essential, Pro or Ultra, billed monthly, quarterly or yearly.');
    const r = await liveCode(req.body && req.body.code, req.uid, req.token.email);
    await db.collection(COL.intents).doc(req.uid).set({ code: r.code, partnerUid: r.partnerUid, plan, cycle, at: now(), expiresAt: now() + INTENT_TTL_MS, email: req.token.email || '' });
    db.collection(COL.codes).doc(r.code).set({ checkouts: FV.increment(1), lastCheckoutAt: now() }, { merge: true }).catch(() => {});
    const item = PRODUCTS[plan].cycles[cycle];
    res.json({ url: item.url, plan, cycle, code: r.code, priceCents: item.priceCents });
  }));

  // ── hooks from settleGumroadSale ──────────────────────────────────────────
  // A verified, unrefunded Gumroad charge just unlocked access for `uid`.
  async function onPaidSale({ uid, saleId, sale }) {
    const hit = partnerPlanOf(sale);
    if (!hit || !uid || !saleId) return null;
    const plan = hit.plan, cycle = hit.cycle;                    // full-price products never earn commission
    // Only real money earns: a $0 charge (Gumroad free-trial start, a 100%-off
    // order) never does, and it leaves the trader's code waiting for the first paid charge.
    const rawPrice = String(sale.price == null ? '' : sale.price), n = Number(rawPrice.replace(/[^0-9.]/g, '')) || 0;
    const orderCents = rawPrice.includes('$') ? Math.round(n * 100) : Math.round(n);
    const trialFlag = (v) => v === true || String(v).toLowerCase() === 'true';
    if (orderCents <= 0 || trialFlag(sale.is_free_trial_purchase) || trialFlag(sale.free_trial)) return null;
    const comRef = db.collection(COL.commissions).doc(String(saleId));
    if ((await comRef.get()).exists) return null;                 // this charge is already handled
    // Who sent this trader: their checkout with a code (fresh, server-recorded).
    let att = null;
    const i = await db.collection(COL.intents).doc(uid).get();
    if (i.exists && Number(i.data().expiresAt || 0) > now()) {
      att = { partnerUid: i.data().partnerUid, code: i.data().code, buyerUid: uid, plan, at: now(), email: i.data().email || '' };
      await db.collection(COL.intents).doc(uid).delete().catch(() => {});
    }
    if (!att) {
      await db.collection(COL.unattributed).doc(String(saleId)).set({ uid, plan, saleId: String(saleId), orderCents, email: sale.email || '', at: now(), reason: 'no code at checkout' });
      console.warn('[partners] partner-price sale with no code on record:', saleId, uid);
      return null;
    }
    if (att.partnerUid === uid) {
      await db.collection(COL.unattributed).doc(String(saleId)).set({ uid, plan, saleId: String(saleId), orderCents, at: now(), reason: 'own code', code: att.code });
      return null;
    }
    const pref = P(att.partnerUid), cref = db.collection(COL.codes).doc(att.code);
    const pairRef = db.collection(COL.pairs).doc(att.partnerUid + '__' + uid);
    const amount = PRODUCTS[plan].commissionCents;
    const created = await db.runTransaction(async (tx) => {
      const [cs, ps, pair] = await Promise.all([tx.get(comRef), tx.get(pref), tx.get(pairRef)]);
      if (cs.exists) return false;
      // One commission per partner per trader: a later code purchase by the same
      // trader still gets the partner price but earns nothing again.
      if (pair.exists && pair.data().saleId && pair.data().active !== false) {
        tx.set(db.collection(COL.unattributed).doc(String(saleId)), { uid, plan, saleId: String(saleId), orderCents, at: now(), reason: 'partner already earned from this trader', code: att.code, partnerUid: att.partnerUid, email: sale.email || '' });
        return false;
      }
      if (!ps.exists || ps.data().status !== 'approved') {
        tx.set(db.collection(COL.unattributed).doc(String(saleId)), { uid, plan, saleId: String(saleId), orderCents, at: now(), reason: 'partner not active', code: att.code, partnerUid: att.partnerUid });
        return false;
      }
      // A partner paying from a second account with their own email is still buying for themselves.
      if (sameMailbox(sale.email, ps.data().email) || sameMailbox(att.email, ps.data().email)) {
        tx.set(db.collection(COL.unattributed).doc(String(saleId)), { uid, plan, saleId: String(saleId), orderCents, at: now(), reason: 'own code (same email)', code: att.code, partnerUid: att.partnerUid, email: sale.email || '' });
        return false;
      }
      tx.set(comRef, {
        partnerUid: att.partnerUid, code: att.code, buyerUid: uid, buyerMask: maskEmail(sale.email), buyerEmail: String(sale.email || '').slice(0, 200), plan, cycle, kind: 'first',
        orderCents, commissionCents: amount, status: 'approved', at: now(), saleId: String(saleId),
      });
      tx.set(pairRef, { partnerUid: att.partnerUid, traderUid: uid, saleId: String(saleId), at: now(), active: true });
      tx.set(pref, { earnedCents: FV.increment(amount), salesCount: FV.increment(1), customers: FV.increment(1), lastSaleAt: now() }, { merge: true });
      tx.set(cref, { sales: FV.increment(1), earnedCents: FV.increment(amount) }, { merge: true });
      return true;
    });
    if (created) console.log(`[partners] +${usd(amount)} to ${att.partnerUid} (${att.code}) for ${plan} sale ${saleId}`);
    return created ? { partnerUid: att.partnerUid, amount } : null;
  }

  // A sale we granted was refunded or charged back: take its commission back.
  async function onRefund(saleId, kind) {
    const comRef = db.collection(COL.commissions).doc(String(saleId));
    await db.runTransaction(async (tx) => {
      const s = await tx.get(comRef);
      if (!s.exists || s.data().status !== 'approved') return;
      const c = s.data();
      tx.set(comRef, { status: 'reversed', reversedAt: now(), reverseReason: kind || 'refund' }, { merge: true });
      // A refunded purchase stops counting as a sale and as a trader brought.
      tx.set(P(c.partnerUid), { earnedCents: FV.increment(-c.commissionCents), reversedCents: FV.increment(c.commissionCents),
        salesCount: FV.increment(-1), customers: FV.increment(c.kind === 'first' ? -1 : 0) }, { merge: true });
      tx.set(db.collection(COL.codes).doc(c.code), { earnedCents: FV.increment(-c.commissionCents), sales: FV.increment(-1) }, { merge: true });
      // The refunded purchase no longer counts as "already earned from this trader".
      if (c.buyerUid) tx.set(db.collection(COL.pairs).doc(c.partnerUid + '__' + c.buyerUid), { active: false, releasedAt: now() }, { merge: true });
    });
  }

  // ══ ADMIN ══════════════════════════════════════════════════════════════════
  app.get('/api/admin/partners/overview', lim.admin, requireAdmin, send(async (req, res) => {
    const [ps, cs, ws, coms, un] = await Promise.all([
      db.collection(COL.partners).limit(1000).get(),
      db.collection(COL.codes).limit(2000).get(),
      db.collection(COL.withdrawals).orderBy('requestedAt', 'desc').limit(400).get(),
      db.collection(COL.commissions).orderBy('at', 'desc').limit(400).get(),
      db.collection(COL.unattributed).orderBy('at', 'desc').limit(100).get(),
    ]);
    const partners = docs(ps).map((p) => Object.assign(publicPartner(p), { note: p.note || '', adminNotes: p.adminNotes || '' })).sort((a, b) => Number(b.appliedAt || 0) - Number(a.appliedAt || 0));
    const names = Object.fromEntries(partners.map((p) => [p.uid, p.name]));
    // Review signals for each open withdrawal (no holdback, so the owner checks these by eye).
    const wlist = docs(ws);
    const risk = {};
    await Promise.all(wlist.filter((w) => w.status === 'requested' || w.status === 'approved').map(async (w) => {
      const all = docs(await db.collection(COL.commissions).where('partnerUid', '==', w.uid).limit(2000).get());
      const live = all.filter((c) => c.status === 'approved');
      const since = Number(w.requestedAt || now()) - 14 * 24 * 3600 * 1000;
      const byBuyer = {};
      live.forEach((c) => { const k = String(c.buyerEmail || c.buyerUid || '').toLowerCase(); if (k) byBuyer[k] = (byBuyer[k] || 0) + 1; });
      const top = Object.entries(byBuyer).sort((a, b) => b[1] - a[1])[0] || null;
      const mAge = w.method && w.method.addedAt ? Number(w.requestedAt) - Number(w.method.addedAt) : null;
      risk[w.id] = {
        freshCents: live.filter((c) => Number(c.at) >= since).reduce((a, c) => a + Number(c.commissionCents || 0), 0),
        reversedCount: all.filter((c) => c.status === 'reversed').length, liveCount: live.length,
        distinctBuyers: Object.keys(byBuyer).length, topBuyer: top ? { who: top[0], count: top[1] } : null,
        methodAgeMs: mAge,
      };
    }));
    res.json({
      partners,
      codes: docs(cs).map((c) => ({ code: c.id, uid: c.uid, partner: names[c.uid] || '', kind: c.kind, status: c.status, createdAt: c.createdAt, decidedAt: c.decidedAt || null,
        note: c.note || '', checkouts: Number(c.checkouts || 0), sales: Number(c.sales || 0), earnedCents: Number(c.earnedCents || 0) })).sort(byAtDesc),
      withdrawals: wlist.map((w) => Object.assign(publicWithdrawal(w), { risk: risk[w.id] || null, uid: w.uid, partner: w.partnerName || names[w.uid] || '', email: w.partnerEmail || '', reference: w.reference || '', adminNote: w.adminNote || '' })),
      commissions: docs(coms).map((c) => ({ id: c.id, at: c.at, partnerUid: c.partnerUid, partner: names[c.partnerUid] || '', code: c.code, plan: c.plan, cycle: c.cycle || 'monthly', kind: c.kind,
        buyer: c.buyerEmail || c.buyerMask || '', buyerUid: c.buyerUid || '', orderCents: c.orderCents, commissionCents: c.commissionCents, status: c.status, reason: c.reverseReason || '' })),
      unattributed: docs(un),
      config: config(),
    });
  }));

  app.post('/api/admin/partners/:uid/decision', lim.admin, requireAdmin, send(async (req, res) => {
    const d = String((req.body && req.body.decision) || ''), note = str(req.body && req.body.note, 500), ref = P(String(req.params.uid || ''));
    const to = { approve: 'approved', reject: 'rejected', suspend: 'suspended', reinstate: 'approved' }[d];
    if (!to) throw httpErr(400, 'Unknown decision.');
    let p;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref); if (!s.exists) throw httpErr(404, 'Partner not found.');
      p = s.data();
      const ok = { approve: ['pending', 'rejected'], reject: ['pending'], suspend: ['approved'], reinstate: ['suspended'] }[d];
      if (!ok.includes(p.status)) throw httpErr(409, 'This partner is ' + p.status + '.');
      tx.set(ref, { status: to, decidedAt: now(), decidedBy: req.adminBy || 'admin', note, updatedAt: now() }, { merge: true });
    });
    // A suspended partner's codes stop working at once (liveCode checks the partner too).
    const first = esc(String(p.name || '').split(' ')[0]);
    if (d === 'approve') mail(p.email, 'You are an ETW Journal partner', '<p>Hi ' + first + ',</p><p>Your partner application is approved. Open your portal to create your code and link. Traders who use it get their purchase at the partner price (for a month: Essential $5, Pro $12, Ultra $33; the same monthly saving for 3 or 12 months). This is a one-time payment that does not renew. You earn $1.50, $3 or $6 on the first paid purchase of every trader you bring.</p><p><a href="' + PORTAL() + '">Open the partner portal</a></p>');
    if (d === 'reject') mail(p.email, 'Your ETW partner application', '<p>Hi ' + first + ',</p><p>Thank you for applying to the ETW Journal partner program. We are not able to approve your application right now.' + (note ? '</p><p>' + esc(note) : '') + '</p><p>You are welcome to apply again later from the partner portal.</p>');
    if (d === 'suspend') mail(p.email, 'Your ETW partner account is suspended', '<p>Hi ' + first + ',</p><p>Your partner account and codes are paused.' + (note ? ' ' + esc(note) : '') + ' Reply to this email if you have questions.</p>');
    res.json({ ok: true, status: to });
  }));

  app.post('/api/admin/partners/:uid/notes', lim.admin, requireAdmin, send(async (req, res) => {
    await P(String(req.params.uid || '')).set({ adminNotes: str(req.body && req.body.notes, 2000) }, { merge: true });
    res.json({ ok: true });
  }));

  app.post('/api/admin/partners/codes/:code/decision', lim.admin, requireAdmin, send(async (req, res) => {
    const d = String((req.body && req.body.decision) || ''), note = str(req.body && req.body.note, 300), code = normCode(req.params.code);
    const to = { approve: 'active', reject: 'rejected', disable: 'disabled', enable: 'active' }[d];
    if (!to) throw httpErr(400, 'Unknown decision.');
    const cref = db.collection(COL.codes).doc(code);
    let c;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(cref); if (!s.exists) throw httpErr(404, 'Code not found.');
      c = s.data();
      const ok = { approve: ['pending'], reject: ['pending'], disable: ['active'], enable: ['disabled'] }[d];
      if (!ok.includes(c.status)) throw httpErr(409, 'This code is ' + c.status + '.');
      tx.set(cref, { status: to, decidedAt: now(), decidedBy: req.adminBy || 'admin', note }, { merge: true });
    });
    const ps = await P(c.uid).get(), p = ps.exists ? ps.data() : {};
    if (d === 'approve') mail(p.email, 'Your partner code ' + code + ' is live', '<p>Your code <b>' + esc(code) + '</b> is approved and works on the ETW Journal payment page from now on.</p><p>Your link: <a href="' + APP + '/payment?code=' + encodeURIComponent(code) + '">' + APP.replace(/^https:\/\//, '') + '/payment?code=' + esc(code) + '</a></p>');
    if (d === 'reject') mail(p.email, 'Your partner code ' + code + ' was not approved', '<p>The code <b>' + esc(code) + '</b> was not approved.' + (note ? ' ' + esc(note) : '') + ' You can submit another one from your partner portal.</p>');
    res.json({ ok: true, status: to });
  }));

  // requested → approved (you are sending the funds) → paid (reference recorded); or rejected.
  app.post('/api/admin/partners/withdrawals/:id/decision', lim.admin, requireAdmin, send(async (req, res) => {
    const d = String((req.body && req.body.decision) || ''), note = str(req.body && req.body.note, 500), reference = str(req.body && req.body.reference, 120);
    const wref = db.collection(COL.withdrawals).doc(String(req.params.id || ''));
    let w;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(wref); if (!s.exists) throw httpErr(404, 'Withdrawal not found.');
      w = s.data(); const pref = P(w.uid);
      if (d === 'approve') {
        if (w.status !== 'requested') throw httpErr(409, 'This withdrawal is ' + w.status + '.');
        tx.set(wref, { status: 'approved', approvedAt: now(), approvedBy: req.adminBy || 'admin', note }, { merge: true });
      } else if (d === 'paid') {
        if (w.status !== 'approved' && w.status !== 'requested') throw httpErr(409, 'This withdrawal is ' + w.status + '.');
        if (!reference) throw httpErr(400, 'Add the transaction reference (hash or bank reference).');
        tx.set(wref, { status: 'paid', paidAt: now(), approvedAt: w.approvedAt || now(), paidBy: req.adminBy || 'admin', reference, note }, { merge: true });
        tx.set(pref, { lockedCents: FV.increment(-w.amountCents), paidCents: FV.increment(w.amountCents), openWithdrawal: null }, { merge: true });
      } else if (d === 'reject') {
        if (w.status !== 'requested' && w.status !== 'approved') throw httpErr(409, 'This withdrawal is ' + w.status + '.');
        if (!note) throw httpErr(400, 'Add a short reason for the partner.');
        tx.set(wref, { status: 'rejected', rejectedAt: now(), rejectedBy: req.adminBy || 'admin', note }, { merge: true });
        tx.set(pref, { lockedCents: FV.increment(-w.amountCents), openWithdrawal: null }, { merge: true });
      } else throw httpErr(400, 'Unknown decision.');
    });
    const msg = {
      approve: ['Withdrawal ' + w.ref + ' approved', '<p>Your withdrawal <b>' + w.ref + '</b> of <b>' + usd(w.amountCents) + '</b> is approved and the funds are on their way.</p>'],
      paid: ['Withdrawal ' + w.ref + ' paid', '<p>Your withdrawal <b>' + w.ref + '</b> of <b>' + usd(w.amountCents) + '</b> has been sent.</p><p>Reference: <b>' + esc(reference) + '</b></p>'],
      reject: ['Withdrawal ' + w.ref + ' was not approved', '<p>Your withdrawal <b>' + w.ref + '</b> of <b>' + usd(w.amountCents) + '</b> was not approved: ' + esc(note) + '</p><p>The amount is back in your available balance.</p>'],
    }[d];
    if (msg) mail(w.partnerEmail, msg[0], msg[1] + '<p><a href="' + PORTAL() + '">Open the partner portal</a></p>');
    res.json({ ok: true });
  }));

  app.post('/api/admin/partners/commissions/:id/reverse', lim.admin, requireAdmin, send(async (req, res) => {
    const note = str(req.body && req.body.note, 300);
    if (!note) throw httpErr(400, 'Add a reason.');
    await onRefund(String(req.params.id || ''), 'admin: ' + note);
    res.json({ ok: true });
  }));

  return { onPaidSale, onRefund };
}

module.exports = { mount, partnerPlanOf, productKeysFor, PRODUCTS, CYCLES, MIN_WITHDRAW_CENTS, _test: { normCode, codeProblem, maskEmail } };
