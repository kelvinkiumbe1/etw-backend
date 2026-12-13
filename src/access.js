// Single source of truth for "does this uid have paid access, and at what tier?"
//
// Access is decided ONLY by the Firebase custom claim written by
// grantSubscription() in server.js ({ subscribed, plan, expiresAt }). The client
// never gets a say — a pirated frontend can copy our HTML but it cannot mint a
// claim, so every gated route stays shut for it.
const { admin } = require('./firebaseAdmin');

// Free-forever accounts (owner / test). Override via env COMP_EMAILS=a@b,c@d.
const COMP_EMAILS = String(process.env.COMP_EMAILS || 'kelvinkiumbe589@gmail.com,ethereumwizard67@gmail.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const isComp = (emailAddr) => !!emailAddr && COMP_EMAILS.includes(String(emailAddr).toLowerCase());

const claimActive = (c) => !!c && c.subscribed === true && (!c.expiresAt || Date.now() < Number(c.expiresAt));

// Resolve access for a uid. `tokenClaims` (the already-verified ID token) is the
// fast path — no extra Firebase round-trip. But an ID token can be up to an hour
// stale, so when it looks inactive we re-read the user record before rejecting:
// somebody who paid 30 seconds ago must not be bounced by their cached token.
// Independent journal accounts store their data under '<uid>__<accountId>'
// (server.js SPACE_SEP); the subscription belongs to the login, so callers that
// only have such a data uid (the EA push path, hosted sync) are resolved to it.
const ownerUid = (id) => String(id || '').split('__')[0];

async function accessFor(uid, tokenClaims) {
  uid = ownerUid(uid);
  if (claimActive(tokenClaims)) {
    return { active: true, plan: tokenClaims.plan || 'essential', expiresAt: tokenClaims.expiresAt || null,
             trial: tokenClaims.trial || null, mt5TrialEndsAt: Number(tokenClaims.mt5TrialEndsAt) || null,
             futTrialEndsAt: Number(tokenClaims.futTrialEndsAt) || null };
  }
  const user = await admin.auth().getUser(uid);
  // Verified only: anyone can sign up with an address they don't own.
  if (user.emailVerified === true && isComp(user.email)) return { active: true, plan: 'pro', comp: true };
  const c = user.customClaims || {};
  return { active: claimActive(c), plan: c.plan || null, expiresAt: c.expiresAt || null,
           trial: c.trial || null, mt5TrialEndsAt: Number(c.mt5TrialEndsAt) || null,
           futTrialEndsAt: Number(c.futTrialEndsAt) || null };
}

// Ultra includes everything in Pro. An expired plan is never Pro, whatever its name.
const isPro = (a) => !!a && a.active === true && (a.plan === 'pro' || String(a.plan || '').toLowerCase() === 'ultra');

// MT5 Direct auto-sync: Pro / Ultra, or a live plan with an unexpired MT5
// trial (the December free trial: claim mt5TrialEndsAt, set only by
// src/trial.js). Read through module.exports so server.js's Ultra-aware isPro
// override applies here too.
const mt5TrialLive = (a) => !!a && a.active === true && Number(a.mt5TrialEndsAt || 0) > Date.now();
const mt5Allowed = (a) => module.exports.isPro(a) || mt5TrialLive(a);

// Futures platforms and Interactive Brokers: Pro / Ultra, or a live plan with an
// unexpired futures trial (a new account's automatic trial: claim futTrialEndsAt,
// set only by src/trial.js).
const futTrialLive = (a) => !!a && a.active === true && Number(a.futTrialEndsAt || 0) > Date.now();
const futuresAllowed = (a) => module.exports.isPro(a) || futTrialLive(a);

// Throwing variant for non-Express callers (e.g. the EA push path, which is
// authed by an X-ETW-Key header rather than a Firebase token).
async function assertAccess(uid, { pro = false } = {}) {
  const a = await accessFor(uid, null);
  if (!a.active) { const e = new Error('A subscription is required.'); e.status = 402; e.code = 'subscription_required'; throw e; }
  if (pro && !isPro(a)) { const e = new Error('This feature is on the Pro plan.'); e.status = 402; e.code = 'pro_required'; throw e; }
  return a;
}

module.exports = { accessFor, assertAccess, isComp, isPro, claimActive, ownerUid, COMP_EMAILS, mt5Allowed, mt5TrialLive, futTrialLive, futuresAllowed };
