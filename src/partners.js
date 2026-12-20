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
  kyc: 'partnerKyc',                // {uid}: identity verification (KYC) details and status
  kycFiles: 'partnerKycFiles',      // {uid}__{front|back|selfie}: ID photos, admin-only
  materials: 'partnerMaterials',    // marketing materials the owner adds
  materialFiles: 'partnerMaterialFiles',
  settings: 'partnerSettings',      // materials: { hidden: [default ids] }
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
// New applications also alert these people (comma-separated in PARTNER_APPLICATION_EMAILS to change it).
// Each address gets its own copy, so no one sees who else was told.
const APPLICATION_ALERT_EMAILS = () => {
  const extra = String(process.env.PARTNER_APPLICATION_EMAILS || 'omondivincent8310@gmail.com').split(',');
  return [...new Set([ADMIN_EMAIL()].concat(extra).map((e) => e.trim().toLowerCase()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))];
};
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
const EMAIL_LOGO = process.env.BRAND_LOGO_URL || 'https://etwjournal.space/assets/etw-logo-email-v4.png';
const EC = { bar: '#1c0d35', page: '#f7f7f9', card: '#ffffff', line: '#e6e4ec', ink: '#15151a', text: '#3a3742', muted: '#6b6875', accent: '#57319b', mark: '#9060f3' };
const EFONT = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const EHEAD = "Outfit,Inter,-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
function emailShell(title, body, cta, footer) {
  const b = String(body).replace(/<p>/g, '<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:' + EC.text + '">');
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>' + esc(title) + '</title></head>'
    + '<body style="margin:0;padding:0;background:' + EC.page + ';-webkit-text-size-adjust:100%">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:' + EC.page + '"><tr><td align="center" style="padding:20px 10px">'
    + '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:' + EC.card + ';border:1px solid ' + EC.line + ';border-radius:12px;overflow:hidden;font-family:' + EFONT + ';color:' + EC.ink + '">'
    + '<tr><td style="background:' + EC.bar + ';padding:14px 18px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>'
    + '<td valign="middle" style="padding-right:10px"><img src="' + EMAIL_LOGO + '" width="34" height="34" alt="" style="display:block;border:0;border-radius:9px"></td>'
    + '<td valign="middle" style="font-family:' + EHEAD + ';font-size:18px;font-weight:900;letter-spacing:.5px;color:#ffffff;white-space:nowrap">ETW <span style="color:' + EC.mark + '">JOURNAL</span> <span style="font-weight:600;color:#bfb4dc;letter-spacing:0">Partners</span></td></tr></table></td></tr>'
    + '<tr><td style="padding:22px 22px 6px"><div style="font-family:' + EHEAD + ';font-size:21px;font-weight:800;color:' + EC.ink + ';margin:0 0 14px">' + esc(title) + '</div>' + b + '</td></tr>'
    + (cta ? '<tr><td style="padding:6px 22px 24px"><a href="' + esc(cta.url) + '" style="display:inline-block;background:' + EC.accent + ';color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 24px;border-radius:8px">' + esc(cta.label) + '</a></td></tr>' : '')
    + '<tr><td style="padding:14px 22px 20px;border-top:1px solid ' + EC.line + ';font-size:12px;line-height:1.6;color:' + EC.muted + '">' + esc(footer) + ' Questions: <a href="mailto:support@etwjournal.com" style="color:' + EC.muted + '">support@etwjournal.com</a></td></tr>'
    + '</table></td></tr></table></body></html>';
}

// ── KYC (identity verification) ──
const KYC_ID_TYPES = { national_id: 'National ID card', passport: 'Passport', drivers_licence: 'Driving licence', alien_id: 'Alien or residence ID' };
const KYC_KINDS = ['front', 'back', 'selfie'];
const MAX_IMG_B64 = 900000;   // per photo, base64 chars (~660 KB): one photo per request stays under the 1 MB body limit
function imageData(v) {
  const m = String(v || '').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw httpErr(400, 'Upload a JPG, PNG or WebP image.');
  if (m[2].length > MAX_IMG_B64) throw httpErr(413, 'That image is too large. Please choose a smaller one.');
  // The bytes must really be the declared image type, not just labelled as one.
  const head = Buffer.from(m[2].slice(0, 24), 'base64');
  const ok = m[1] === 'image/jpeg' ? head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
    : m[1] === 'image/png' ? head.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : head.slice(0, 4).toString('latin1') === 'RIFF' && head.slice(8, 12).toString('latin1') === 'WEBP';
  if (!ok || m[2].length < 32) throw httpErr(400, 'That file is not a readable JPG, PNG or WebP image.');
  return { mime: m[1], data: m[2] };
}
const nameWords = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z ]+/g, ' ').split(/\s+/).filter((w) => w.length > 1);
// Does a payout account name belong to the verified person? At least two shared name words (or all of a one-word name).
function namesMatch(a, b) {
  const A = new Set(nameWords(a)), B = nameWords(b); if (!A.size || !B.length) return false;
  const shared = B.filter((w) => A.has(w)).length; return shared >= Math.min(2, A.size, B.length);
}

// ── Marketing materials: built-in ones (the owner can hide them) ──
const DEFAULT_MATERIALS = [
  { id: 'd-post-whatsapp', kind: 'post', title: 'WhatsApp or Telegram', text: 'I log every trade in ETW Journal. It syncs MT5, cTrader and prop-firm accounts automatically, and the reports show exactly where my edge is and where I leak money.\n\nUse my code {CODE} and your first month is cheaper:\n{LINK}' },
  { id: 'd-post-x', kind: 'post', title: 'X (Twitter)', text: 'The day I started journaling every trade properly, my results started making sense.\n\nI use ETW Journal: auto-sync from MT5, P&L calendar, playbooks and an AI coach.\n\nCode {CODE} gets you a lower price:\n{LINK}' },
  { id: 'd-post-ig', kind: 'post', title: 'Instagram or TikTok caption', text: 'How I review my trading week in 10 minutes 📓\nETW Journal pulls my trades in automatically and shows my win rate, R and mistakes by setup.\nCode {CODE} for a cheaper first month. Link: {LINK}\n#forex #daytrading #propfirm #tradingjournal' },
  { id: 'd-post-yt', kind: 'post', title: 'YouTube description', text: "ETW Journal, the trading journal I use in this video: {LINK}\nUse code {CODE} at checkout for the partner price.\n(I'm an ETW partner and earn a commission when you subscribe.)" },
  { id: 'd-img-hero', kind: 'image', title: 'Journal and AI coach overview', src: '/assets/partners/etw-hero-v3-1600.webp' },
  { id: 'd-img-dash', kind: 'image', title: 'Dashboard, dark', src: '/assets/partners/etw-dash-dark-v4.webp' },
  { id: 'd-img-cal', kind: 'image', title: 'P&L calendar, square post', src: '/assets/partners/etw-share-calendar-dark.webp', fit: true },
  { id: 'd-img-prop', kind: 'image', title: 'Prop firm tracking', src: '/assets/partners/etw-prop-dash.webp' },
  { id: 'd-img-replay', kind: 'image', title: 'Trade Replay', src: '/assets/partners/etw-replay-chart-v3.webp' },
  { id: 'd-img-ai', kind: 'image', title: 'ETW AI coach', src: '/assets/partners/etw-ai-chat-coach.webp', fit: true },
];

// Document ids from URLs: plain characters only, so a path can never reach another collection.
const safeId = (v) => { const id = String(v || ''); if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw httpErr(404, 'Not found.'); return id; };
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
  // Emails share the look of the journal review emails: purple bar with the ETW
  // logo, a white heading strip, the message, one button, a quiet footer.
  // opts: { title, cta: { label, url } | false, admin: true (button to the admin page) }
  const mail = (to, subject, body, opts) => {
    if (!to || !email || !email.configured || !email.configured()) return;
    opts = opts || {};
    const cta = opts.cta === false ? null : (opts.cta || (opts.admin ? { label: 'Open the partner admin page', url: APP + '/partners-admin' } : { label: 'Open the partner portal', url: PORTAL() }));
    const html = emailShell(opts.title || subject, body, cta, opts.admin ? 'Sent to the ETW Journal partner program admin.' : 'You get this because you have an ETW Journal partner account.');
    const text = (opts.title || subject) + '\n\n' + String(body).replace(/<br\s*\/?>/g, '\n').replace(/<\/p>/g, '\n\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim() + (cta ? '\n\n' + cta.label + ': ' + cta.url : '');
    email.sendEmail({ to, subject, html, text }).catch((e) => console.warn('[partners] mail:', e.message));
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
      kyc: await kycView(uid),
      materials: await materialsList(false),
    };
  }
  // ── KYC read model ────────────────────────────────────────────────────────
  const KYC = (uid) => db.collection(COL.kyc).doc(uid);
  const KF = (uid, kind) => db.collection(COL.kycFiles).doc(uid + '__' + kind);
  function publicKyc(k) {
    if (!k) return { status: 'none', files: {} };
    return { status: k.status || 'draft', legalName: k.legalName || '', dob: k.dob || '', country: k.country || '', idType: k.idType || '',
      idLast4: String(k.idNumber || '').slice(-4), submittedAt: k.submittedAt || null, decidedAt: k.decidedAt || null,
      note: k.status === 'rejected' ? (k.note || '') : '', files: k.files || {} };
  }
  async function kycView(uid) { const s = await KYC(uid).get(); return publicKyc(s.exists ? s.data() : null); }
  // ── materials read model ──────────────────────────────────────────────────
  async function materialsList(forAdmin) {
    const [ms, st] = await Promise.all([
      db.collection(COL.materials).limit(200).get(),
      db.collection(COL.settings).doc('materials').get(),
    ]);
    const hidden = new Set((st.exists && st.data().hidden) || []);
    const custom = docs(ms).sort(byAtDesc).map((m) => ({ id: m.id, kind: m.kind, title: m.title, text: m.text || '', fit: !!m.fit, custom: true,
      url: m.kind === 'image' ? '/partner-materials/' + encodeURIComponent(m.id) + '?v=' + (m.createdAt || 0) : '', createdAt: m.createdAt || 0 }));
    const defaults = DEFAULT_MATERIALS.map((m) => ({ id: m.id, kind: m.kind, title: m.title, text: m.text || '', fit: !!m.fit, custom: false,
      url: m.src ? APP + m.src : '', hidden: hidden.has(m.id) }));
    const all = custom.concat(defaults);
    return forAdmin ? all : all.filter((m) => !m.hidden);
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
  // Live updates for the portal: a cheap fingerprint of everything that changes without the partner
  // doing anything (commissions, withdrawals, verification, codes, account status). Two or three reads;
  // the portal reloads /api/partner/me only when the fingerprint changes.
  app.get('/api/partner/pulse', lim.read, requireAuth, send(async (req, res) => {
    const [ps, ks] = await Promise.all([P(req.uid).get(), db.collection(COL.kyc).doc(req.uid).get()]);
    if (!ps.exists) return res.json({ sig: 'none' });
    const p = ps.data(), k = ks.exists ? ks.data() : {};
    let w = '';
    if (p.openWithdrawal) { const ws = await db.collection(COL.withdrawals).doc(String(p.openWithdrawal)).get(); if (ws.exists) w = ws.data().status || ''; }
    const parts = [p.status, p.earnedCents, p.lockedCents, p.paidCents, p.reversedCents, p.salesCount, p.openWithdrawal, w, p.defaultCode, p.updatedAt, p.decidedAt, p.codesAt,
      k.status, k.updatedAt, k.decidedAt];
    res.set('Cache-Control', 'no-store');
    res.json({ sig: crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 16) });
  }));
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
    for (const to of APPLICATION_ALERT_EMAILS()) mail(to, 'New partner application: ' + name, '<p><b>' + esc(name) + '</b> (' + esc(out.email) + ', ' + esc(country) + ') applied to the ETW partner program.</p><p>Promotes via: '
      + esc(channels.join(', ')) + '<br>Audience: ' + esc(audience) + '</p>', { title: 'New partner application', admin: true });
    mail(out.email, 'We received your ETW partner application', '<p>Hi ' + esc(name.split(' ')[0]) + ',</p><p>Thanks for applying to the ETW Journal partner program. We review every application and will email you as soon as it is decided. You can follow its status in your partner portal.</p>', { title: 'Application received' });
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
    mail(ADMIN_EMAIL(), 'Partner code to review: ' + code, '<p><b>' + esc(p.name) + '</b> (' + esc(p.email) + ') asked for the code <b>' + esc(code) + '</b>.</p>', { title: 'A partner code needs your review', admin: true });
    mail(p.email, 'Your partner code ' + code + ' was sent for review', '<p>We received your request for the code <b>' + esc(code) + '</b>. It starts working once it is approved, and we will email you either way.</p>', { title: 'Code sent for review' });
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
      + ' was added to your partner account.</p><p>If this was not you, change your password right away and email support@etwjournal.com.</p>', { title: 'New withdrawal method added' });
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
    // Money leaves only to a partner whose identity was checked and approved.
    const kycSnap = await KYC(req.uid).get();
    if (!kycSnap.exists || kycSnap.data().status !== 'approved') throw httpErr(403, 'Verify your identity before withdrawing. Open Verification in your partner portal.', 'kyc_required');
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
      + (w.method.type === 'usdt' ? 'USDT ' + esc(w.method.network) + ' wallet' : esc(w.method.bank) + ' account') + '.</p>', { title: 'Withdrawal request ' + w.ref, admin: true });
    mail(p.email, 'We received your withdrawal request ' + w.ref, '<p>Your request <b>' + w.ref + '</b> to withdraw <b>' + usd(amountCents) + '</b> to your '
      + (w.method.type === 'usdt' ? 'USDT ' + esc(w.method.network) + ' wallet ending ' + esc(String(w.method.address).slice(-6)) : esc(w.method.bank) + ' account ending ' + esc(String(w.method.accountNumber).slice(-4))) + ' is waiting for review. We will email you when it is approved and again when the money is sent.</p>', { title: 'Withdrawal request received' });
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
  // Public code check for the pricing section of etwjournal.space: is the code live, and what are
  // the partner prices. Nothing about the partner is returned. Buying still happens on etwiz.space,
  // signed in, where the code is checked again (own code, active plan) before checkout.
  // Outside /api so it needs no App Check token; CORS is opened here for the two ETW sites only.
  const OFFER_ORIGINS = ['https://etwjournal.space', 'https://www.etwjournal.space', 'https://etwiz.space', 'https://www.etwiz.space'];
  app.get('/partner-offer', lim.coupon, send(async (req, res) => {
    const o = String(req.get('origin') || '');
    if (OFFER_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) { res.set('Access-Control-Allow-Origin', o); res.set('Vary', 'Origin'); }
    res.set('Cache-Control', 'no-store');
    const code = normCode(req.query.code);
    if (!/^[A-Z][A-Z0-9]{2,11}$/.test(code)) throw httpErr(400, 'That code is not valid.');
    const cs = await db.collection(COL.codes).doc(code).get();
    if (!cs.exists || cs.data().status !== 'active') throw httpErr(404, 'That code is not valid.');
    const ps = await P(cs.data().uid).get();
    if (!ps.exists || ps.data().status !== 'approved') throw httpErr(404, 'That code is not valid.');
    res.json({ valid: true, code, plans: planTable(false) });
  }));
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
    if (created) {
      console.log(`[partners] +${usd(amount)} to ${att.partnerUid} (${att.code}) for ${plan} sale ${saleId}`);
      P(att.partnerUid).get().then((ps) => {
        const pe = ps.exists ? ps.data() : null;
        if (pe) mail(pe.email, 'You earned ' + usd(amount) + ' from a new trader', '<p>A trader just paid for ETW Journal ' + (PRODUCTS[plan] ? plan.charAt(0).toUpperCase() + plan.slice(1) : '') + ' with your code <b>' + esc(att.code) + '</b>.</p><p><b>' + usd(amount) + '</b> was added to your partner balance.</p>', { title: 'New commission: ' + usd(amount) });
      }).catch(() => {});
    }
    return created ? { partnerUid: att.partnerUid, amount } : null;
  }

  // A sale we granted was refunded or charged back: take its commission back.
  async function onRefund(saleId, kind) {
    const comRef = db.collection(COL.commissions).doc(String(saleId));
    let rev = null;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(comRef);
      if (!s.exists || s.data().status !== 'approved') return;
      const c = s.data(); rev = c;
      tx.set(comRef, { status: 'reversed', reversedAt: now(), reverseReason: kind || 'refund' }, { merge: true });
      // A refunded purchase stops counting as a sale and as a trader brought.
      tx.set(P(c.partnerUid), { earnedCents: FV.increment(-c.commissionCents), reversedCents: FV.increment(c.commissionCents),
        salesCount: FV.increment(-1), customers: FV.increment(c.kind === 'first' ? -1 : 0) }, { merge: true });
      tx.set(db.collection(COL.codes).doc(c.code), { earnedCents: FV.increment(-c.commissionCents), sales: FV.increment(-1) }, { merge: true });
      // The refunded purchase no longer counts as "already earned from this trader".
      if (c.buyerUid) tx.set(db.collection(COL.pairs).doc(c.partnerUid + '__' + c.buyerUid), { active: false, releasedAt: now() }, { merge: true });
    });
    if (rev) {
      const why = /^admin: /.test(kind || '') ? String(kind).slice(7) : 'The purchase was ' + (/charge/i.test(kind || '') ? 'charged back' : 'refunded') + '.';
      P(rev.partnerUid).get().then((ps) => {
        const pe = ps.exists ? ps.data() : null;
        if (pe) mail(pe.email, 'A commission of ' + usd(rev.commissionCents) + ' was reversed', '<p>The ' + usd(rev.commissionCents) + ' commission from code <b>' + esc(rev.code) + '</b> was taken off your balance. ' + esc(why) + '</p>', { title: 'Commission reversed' });
      }).catch(() => {});
    }
  }

  // ── partner: identity verification (KYC) ─────────────────────────────────
  // Photos go up one at a time (each request stays under the 1 MB body limit),
  // then the details are submitted. Photos are stored server-side only and are
  // shown to the admin, never back to any browser except the admin page.
  const KYC_LABEL = { front: 'the front of your ID', back: 'the back of your ID', selfie: 'a selfie holding your ID' };
  async function kycPartner(req) {
    const ps = await P(req.uid).get();
    if (!ps.exists) throw httpErr(403, 'Apply to the partner program first.');
    if (ps.data().status === 'suspended') throw httpErr(403, 'Your partner account is suspended.');
    return ps.data();
  }
  app.post('/api/partner/kyc/file', lim.write, requireAuth, send(async (req, res) => {
    needVerified(req);
    const b = req.body || {}, kind = String(b.kind || '');
    if (!KYC_KINDS.includes(kind)) throw httpErr(400, 'Unknown photo.');
    const img = imageData(b.data);
    await kycPartner(req);
    await db.runTransaction(async (tx) => {
      const ks = await tx.get(KYC(req.uid)); const k = ks.exists ? ks.data() : {};
      if (k.status === 'pending') throw httpErr(409, 'Your verification is being reviewed. You can change it only if it is not approved.');
      if (k.status === 'approved') throw httpErr(409, 'Your identity is already verified.');
      tx.set(KF(req.uid, kind), { uid: req.uid, kind, mime: img.mime, data: img.data, at: now() });
      tx.set(KYC(req.uid), { uid: req.uid, status: k.status === 'rejected' ? 'rejected' : 'draft', files: Object.assign({}, k.files || {}, { [kind]: now() }), updatedAt: now() }, { merge: true });
    });
    res.json({ kyc: await kycView(req.uid) });
  }));
  app.post('/api/partner/kyc', lim.write, requireAuth, send(async (req, res) => {
    needVerified(req);
    const b = req.body || {};
    const legalName = str(b.legalName, 100), country = str(b.country, 60), idType = String(b.idType || '');
    const idNumber = str(b.idNumber, 30).toUpperCase(), dob = String(b.dob || '');
    if (nameWords(legalName).length < 2) throw httpErr(400, 'Enter your full legal name as it appears on your ID, first and last name.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || isNaN(new Date(dob + 'T00:00:00Z'))) throw httpErr(400, 'Enter your date of birth.');
    const age = (now() - new Date(dob + 'T00:00:00Z').getTime()) / (365.25 * 864e5);
    if (age < 18 || age > 110) throw httpErr(400, 'You must be at least 18 years old to receive payouts.');
    if (!country) throw httpErr(400, 'Choose the country that issued your ID.');
    if (!KYC_ID_TYPES[idType]) throw httpErr(400, 'Choose the type of ID.');
    if (!/^[A-Z0-9][A-Z0-9 -]{3,29}$/.test(idNumber)) throw httpErr(400, 'Enter the ID number exactly as it appears on the document.');
    const p = await kycPartner(req);
    await db.runTransaction(async (tx) => {
      const ks = await tx.get(KYC(req.uid)); const k = ks.exists ? ks.data() : {};
      if (k.status === 'pending') throw httpErr(409, 'Your verification is already being reviewed.');
      if (k.status === 'approved') throw httpErr(409, 'Your identity is already verified.');
      const f = k.files || {};
      const missing = ['front'].concat(idType === 'passport' ? [] : ['back'], ['selfie']).filter((x) => !f[x]);
      if (missing.length) throw httpErr(400, 'Add a photo of ' + missing.map((x) => KYC_LABEL[x]).join(' and ') + '.');
      tx.set(KYC(req.uid), { uid: req.uid, status: 'pending', legalName, dob, country, idType, idNumber, submittedAt: now(), decidedAt: null, note: '',
        email: p.email || '', partnerName: p.name || '', updatedAt: now() }, { merge: true });
    });
    mail(ADMIN_EMAIL(), 'Identity verification to review: ' + legalName, '<p><b>' + esc(p.name) + '</b> (' + esc(p.email) + ') sent their ID for verification: ' + esc(KYC_ID_TYPES[idType]) + ', ' + esc(country) + '.</p>', { title: 'Identity verification to review', admin: true });
    mail(p.email, 'We received your identity verification', '<p>Thanks. ETW Verify is reviewing your documents, and we will email you as soon as they are approved. You can withdraw once they are.</p>', { title: 'Verification received' });
    res.json({ kyc: await kycView(req.uid) });
  }));

  // ── marketing images (public: they are made to be shared) ───────────────
  // Served outside /api so they load in a plain <img> even if App Check enforcement is turned on.
  const lim_img = rl(60 * 1000, 300, 'Too many requests, please slow down.');
  app.get('/partner-materials/:id', lim_img, send(async (req, res) => {
    const id = safeId(req.params.id);
    const [ms, fs] = await Promise.all([db.collection(COL.materials).doc(id).get(), db.collection(COL.materialFiles).doc(id).get()]);
    if (!ms.exists || !fs.exists || ms.data().kind !== 'image') throw httpErr(404, 'Not found.');
    const f = fs.data();
    res.set('Content-Type', f.mime || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', 'inline; filename="etw-' + id.replace(/[^a-z0-9-]/gi, '') + '.' + String(f.mime || 'image/jpeg').split('/')[1] + '"');
    res.send(Buffer.from(f.data, 'base64'));
  }));

  // Owner sign-in for the admin pages: make sure the owner's Google account is on the admin list
  // (admins/{uid}), so the partner admin page works with a normal Google or email-and-password sign-in.
  // Only an existing account with a verified email is added; nobody is ever removed. Change or add
  // owners with ADMIN_OWNER_EMAILS (comma-separated).
  (async () => {
    const owners = String(process.env.ADMIN_OWNER_EMAILS || 'ethereumwizardtrades@gmail.com').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    for (const em of owners) {
      try {
        const u = await admin.auth().getUserByEmail(em);
        if (!u.emailVerified) { console.warn('[partners] owner ' + em + ' not added to admins: email not verified'); continue; }
        const ref = db.collection('admins').doc(u.uid);
        if ((await ref.get()).exists) continue;
        await ref.set({ role: 'owner', email: em, addedAt: now(), addedBy: 'owner-sign-in' });
        console.log('[partners] added ' + em + ' to admins');
      } catch (e) { console.warn('[partners] owner ' + em + ' not added to admins: ' + (e.code || e.message)); }
    }
  })();

  // ══ ADMIN ══════════════════════════════════════════════════════════════════
  app.get('/api/admin/partners/overview', lim.admin, requireAdmin, send(async (req, res) => {
    const [ps, cs, ws, coms, un] = await Promise.all([
      db.collection(COL.partners).limit(1000).get(),
      db.collection(COL.codes).limit(2000).get(),
      db.collection(COL.withdrawals).orderBy('requestedAt', 'desc').limit(400).get(),
      db.collection(COL.commissions).orderBy('at', 'desc').limit(400).get(),
      db.collection(COL.unattributed).orderBy('at', 'desc').limit(100).get(),
    ]);
    const kycAll = Object.fromEntries(docs(await db.collection(COL.kyc).limit(1000).get()).map((k) => [k.id, k]));
    const partners = docs(ps).map((p) => Object.assign(publicPartner(p), { note: p.note || '', adminNotes: p.adminNotes || '', kycStatus: (kycAll[p.id] && kycAll[p.id].status) || 'none' })).sort((a, b) => Number(b.appliedAt || 0) - Number(a.appliedAt || 0));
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
        kycStatus: (kycAll[w.uid] && kycAll[w.uid].status) || 'none', kycName: (kycAll[w.uid] && kycAll[w.uid].legalName) || '',
        nameMatch: w.method && w.method.type === 'ke_bank' && kycAll[w.uid] ? namesMatch(kycAll[w.uid].legalName, w.method.accountName) : null,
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
    if (d === 'approve') mail(p.email, 'You are an ETW Journal partner', '<p>Hi ' + first + ',</p><p>Your partner application is approved. Open your portal to create your code and link. Traders who use it get their purchase at the partner price (for a month: Essential $5, Pro $12, Ultra $33; the same monthly saving for 3 or 12 months). This is a one-time payment that does not renew. You earn $1.50, $3 or $6 on the first paid purchase of every trader you bring.</p><p>Before your first withdrawal, verify your identity under Verification in the portal.</p>', { title: 'Welcome to the partner program' });
    if (d === 'reject') mail(p.email, 'Your ETW partner application', '<p>Hi ' + first + ',</p><p>Thank you for applying to the ETW Journal partner program. We are not able to approve your application right now.' + (note ? '</p><p>' + esc(note) : '') + '</p><p>You are welcome to apply again later from the partner portal.</p>', { title: 'About your application' });
    if (d === 'suspend') mail(p.email, 'Your ETW partner account is suspended', '<p>Hi ' + first + ',</p><p>Your partner account and codes are paused.' + (note ? ' ' + esc(note) : '') + '</p><p>If you think this is a mistake, email support@etwjournal.com.</p>', { title: 'Partner account suspended', cta: false });
    if (d === 'reinstate') mail(p.email, 'Your ETW partner account is active again', '<p>Hi ' + first + ',</p><p>Your partner account and codes are working again.</p>', { title: 'Partner account reinstated' });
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
      tx.set(P(c.uid), { codesAt: now() }, { merge: true });   // lets the portal's live check notice the change
    });
    const ps = await P(c.uid).get(), p = ps.exists ? ps.data() : {};
    if (d === 'approve') mail(p.email, 'Your partner code ' + code + ' is live', '<p>Your code <b>' + esc(code) + '</b> is approved and works on the ETW Journal payment page from now on.</p><p>Your link: <a href="' + APP + '/payment?code=' + encodeURIComponent(code) + '" style="color:#57319b">' + APP.replace(/^https:\/\//, '') + '/payment?code=' + esc(code) + '</a></p>', { title: 'Your code is approved' });
    if (d === 'reject') mail(p.email, 'Your partner code ' + code + ' was not approved', '<p>The code <b>' + esc(code) + '</b> was not approved.' + (note ? ' ' + esc(note) : '') + '</p><p>You can submit another one from your partner portal.</p>', { title: 'Code not approved' });
    if (d === 'disable') mail(p.email, 'Your partner code ' + code + ' was turned off', '<p>The code <b>' + esc(code) + '</b> no longer works at checkout.' + (note ? ' ' + esc(note) : '') + '</p><p>Your other codes are not affected.</p>', { title: 'Code turned off' });
    if (d === 'enable') mail(p.email, 'Your partner code ' + code + ' works again', '<p>The code <b>' + esc(code) + '</b> works at checkout again.</p>', { title: 'Code turned back on' });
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
      if (d === 'approve' || d === 'paid') {
        const ks = await tx.get(KYC(w.uid));
        if (!ks.exists || ks.data().status !== 'approved') throw httpErr(409, 'This partner\'s identity is not verified. Approve their verification first, or reject this withdrawal.');
      }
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
      approve: ['Withdrawal ' + w.ref + ' approved', '<p>Your withdrawal <b>' + w.ref + '</b> of <b>' + usd(w.amountCents) + '</b> is approved. We are sending the funds now and will email you the transaction reference once they are sent.</p>', 'Withdrawal approved'],
      paid: ['Withdrawal ' + w.ref + ' paid', '<p>Your withdrawal <b>' + w.ref + '</b> of <b>' + usd(w.amountCents) + '</b> has been sent.</p><p>Reference: <b>' + esc(reference) + '</b></p><p>Bank transfers can take a little time to show in your account. USDT arrives once the network confirms it.</p>', 'Withdrawal paid'],
      reject: ['Withdrawal ' + w.ref + ' was not approved', '<p>Your withdrawal <b>' + w.ref + '</b> of <b>' + usd(w.amountCents) + '</b> was not approved: ' + esc(note) + '</p><p>The amount is back in your available balance.</p>', 'Withdrawal not approved'],
    }[d];
    if (msg) mail(w.partnerEmail, msg[0], msg[1], { title: msg[2] });
    res.json({ ok: true });
  }));

  app.post('/api/admin/partners/commissions/:id/reverse', lim.admin, requireAdmin, send(async (req, res) => {
    const note = str(req.body && req.body.note, 300);
    if (!note) throw httpErr(400, 'Add a reason.');
    await onRefund(String(req.params.id || ''), 'admin: ' + note);
    res.json({ ok: true });
  }));

  // ── admin: identity verification ─────────────────────────────────────────
  app.get('/api/admin/partners/kyc', lim.admin, requireAdmin, send(async (req, res) => {
    const [ks, ps] = await Promise.all([db.collection(COL.kyc).limit(1000).get(), db.collection(COL.partners).limit(1000).get()]);
    const partners = Object.fromEntries(docs(ps).map((p) => [p.id, p]));
    const items = docs(ks).filter((k) => k.status && k.status !== 'draft').map((k) => {
      const p = partners[k.id] || {};
      const methods = (p.methods || []).map((m) => ({ label: m.type === 'usdt' ? 'USDT ' + m.network + ' wallet' : m.bank + ' account (' + m.accountName + ')',
        match: m.type === 'usdt' ? null : namesMatch(k.legalName, m.accountName) }));
      return { uid: k.id, status: k.status, legalName: k.legalName || '', dob: k.dob || '', country: k.country || '', idType: KYC_ID_TYPES[k.idType] || k.idType || '',
        idNumber: k.idNumber || '', submittedAt: k.submittedAt || null, decidedAt: k.decidedAt || null, decidedBy: k.decidedBy || '', note: k.note || '', files: k.files || {},
        partner: p.name || k.partnerName || '', email: p.email || k.email || '', partnerStatus: p.status || '', nameMatchesApplication: namesMatch(k.legalName, p.name), methods };
    }).sort((a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || Number(b.submittedAt || 0) - Number(a.submittedAt || 0));
    res.json({ items });
  }));
  app.get('/api/admin/partners/kyc/:uid/files', lim.admin, requireAdmin, send(async (req, res) => {
    const uid = String(req.params.uid || '');
    const snaps = await Promise.all(KYC_KINDS.map((k) => KF(uid, k).get()));
    const out = {};
    snaps.forEach((s, i) => { if (s.exists) out[KYC_KINDS[i]] = 'data:' + (s.data().mime || 'image/jpeg') + ';base64,' + s.data().data; });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  }));
  app.post('/api/admin/partners/kyc/:uid/decision', lim.admin, requireAdmin, send(async (req, res) => {
    const uid = String(req.params.uid || ''), d = String((req.body && req.body.decision) || ''), note = str(req.body && req.body.note, 500);
    if (!['approve', 'reject'].includes(d)) throw httpErr(400, 'Unknown decision.');
    if (d === 'reject' && !note) throw httpErr(400, 'Write a short reason for the partner, so they know what to fix.');
    let k = null;
    await db.runTransaction(async (tx) => {
      const ks = await tx.get(KYC(uid));
      if (!ks.exists) throw httpErr(404, 'No verification found.');
      k = ks.data();
      if (d === 'approve' && k.status !== 'pending') throw httpErr(409, 'This verification is ' + k.status + '.');
      if (d === 'reject' && !['pending', 'approved'].includes(k.status)) throw httpErr(409, 'This verification is ' + k.status + '.');
      tx.set(KYC(uid), { status: d === 'approve' ? 'approved' : 'rejected', decidedAt: now(), decidedBy: req.adminBy || 'admin', note: d === 'reject' ? note : '', updatedAt: now() }, { merge: true });
    });
    const ps = await P(uid).get(); const to = (ps.exists && ps.data().email) || k.email;
    const first = esc(String((ps.exists && ps.data().name) || '').split(' ')[0]);
    if (d === 'approve') mail(to, 'Your identity is verified', '<p>Hi ' + first + ',</p><p>Your identity verification is approved. You can now request withdrawals from your partner portal.</p>', { title: 'Identity verified' });
    else mail(to, 'Your identity verification needs another look', '<p>Hi ' + first + ',</p><p>We could not approve your identity verification: ' + esc(note) + '</p><p>Open Verification in your partner portal to fix it and send it again.</p>', { title: 'Verification not approved' });
    res.json({ ok: true });
  }));

  // ── admin: marketing materials ───────────────────────────────────────────
  app.get('/api/admin/partners/materials', lim.admin, requireAdmin, send(async (req, res) => {
    res.json({ items: await materialsList(true) });
  }));
  app.post('/api/admin/partners/materials', lim.admin, requireAdmin, send(async (req, res) => {
    const b = req.body || {}, kind = String(b.kind || ''), title = str(b.title, 80);
    if (!['image', 'post'].includes(kind)) throw httpErr(400, 'Choose an image or a post.');
    if (title.length < 2) throw httpErr(400, 'Give it a short title.');
    const ref = db.collection(COL.materials).doc();
    if (kind === 'post') {
      const text = String(b.text == null ? '' : b.text).replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 1500);
      if (text.length < 10) throw httpErr(400, 'Write the post text.');
      await ref.set({ kind, title, text, createdAt: now(), createdBy: req.adminBy || 'admin' });
    } else {
      const img = imageData(b.data);
      await db.collection(COL.materialFiles).doc(ref.id).set({ mime: img.mime, data: img.data, at: now() });
      await ref.set({ kind, title, fit: !!b.fit, createdAt: now(), createdBy: req.adminBy || 'admin' });
    }
    res.json({ items: await materialsList(true) });
  }));
  app.post('/api/admin/partners/materials/:id/remove', lim.admin, requireAdmin, send(async (req, res) => {
    const id = safeId(req.params.id);
    if (DEFAULT_MATERIALS.some((m) => m.id === id)) {
      const st = db.collection(COL.settings).doc('materials'); const cur = await st.get();
      const hidden = new Set((cur.exists && cur.data().hidden) || []); hidden.add(id);
      await st.set({ hidden: [...hidden] }, { merge: true });
    } else {
      await db.collection(COL.materials).doc(id).delete();
      await db.collection(COL.materialFiles).doc(id).delete().catch(() => {});
    }
    res.json({ items: await materialsList(true) });
  }));
  app.post('/api/admin/partners/materials/:id/restore', lim.admin, requireAdmin, send(async (req, res) => {
    const id = safeId(req.params.id);
    const st = db.collection(COL.settings).doc('materials'); const cur = await st.get();
    const hidden = ((cur.exists && cur.data().hidden) || []).filter((x) => x !== id);
    await st.set({ hidden }, { merge: true });
    res.json({ items: await materialsList(true) });
  }));

  return { onPaidSale, onRefund };
}

module.exports = { mount, partnerPlanOf, productKeysFor, PRODUCTS, CYCLES, MIN_WITHDRAW_CENTS, _test: { normCode, codeProblem, maskEmail } };
