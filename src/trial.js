// ══════════════════════════════════════════════════════════════
//  FREE TRIAL (December campaign)
// ══════════════════════════════════════════════════════════════
// Two kinds, one per person, ever:
//   full — someone who has never had access starts 14 days of Essential plus
//          MT5 Direct auto-sync from the pricing card ("Start free trial").
//          Claims: subscribed:true, plan:'essential', expiresAt = end,
//          trial:'full', trialEndsAt = end, mt5TrialEndsAt = end.
//          When it ends the normal subscription gate (Firestore hasSub() and
//          every requireSub route) shuts, so the app shows the pricing card.
//   mt5  — an active Essential subscriber gets 14 days of MT5 Direct auto-sync,
//          started the first time they connect an MT5 account for auto-sync.
//          Claim: mt5TrialEndsAt = end. Nothing else about the plan changes.
// A trial is never Pro: plan stays 'essential', so ETW AI, Mentor mode, Trade
// Replay, backtesting and every other Pro / Ultra gate stay shut.
//
// One trial per person is enforced three ways, all server-side (the client can
// neither write claims nor these collections — the rules' catch-all denies them):
//   trials/{uid}          one per account, of either kind
//   trialKeys/{hash}      one per email address (Gmail dots and +tags ignored)
//   trialMt5/{accountKey} an MT5 login auto-syncs on a trial for one person only
//   trialDevices/{hash}   one per device (the app's device id, plus every
//                         device the account has signed in from, recorded
//                         server-side at sign-in in users/{uid}/private/knownDevices)
//   trialIps/{hash}       at most TRIAL_MAX_PER_IP_DAY trials a day from one network
// Temporary / disposable inboxes can't start one, Gmail dots and +tags are the
// same mailbox, only verified addresses qualify, and only people who never paid.
// Trials can be started between TRIAL_OPEN_FROM and TRIAL_OPEN_UNTIL (env,
// defaults: 1 December 2026 to the end of 31 December 2026, Nairobi time); a
// trial started on the last day still runs its full 14 days.
//
// Automatic trial for new accounts (from 1 January 2027): an account created on
// or after TRIAL_AUTO_FROM (env, default 2027-01-01 00:00 Nairobi) gets the full
// trial by itself the first time the app asks /api/subscribe/me — no button.
// It runs TRIAL_AUTO_DAYS (default 7) and also unlocks futures platforms and
// Interactive Brokers (claim futTrialEndsAt), which are otherwise Pro / Ultra.
// Same rules as above: verified email, not disposable, never paid, one per
// account / mailbox / device, a few a day per network. The account's creation
// time comes from Firebase Auth, so nobody can make an old account look new.
const crypto = require('crypto');
const { admin } = require('./firebaseAdmin');
const access = require('./access');
const email = require('./email');

const DAY = 24 * 60 * 60 * 1000;
const TRIAL_DAYS = Math.max(1, Math.min(31, parseInt(process.env.TRIAL_DAYS || '14', 10) || 14));
const OPEN_FROM = Date.parse(process.env.TRIAL_OPEN_FROM || '2026-12-01T00:00:00+03:00');
const OPEN_UNTIL = Date.parse(process.env.TRIAL_OPEN_UNTIL || '2027-01-01T00:00:00+03:00');
const AUTO_FROM = Date.parse(process.env.TRIAL_AUTO_FROM || '2027-01-01T00:00:00+03:00');
const AUTO_DAYS = Math.max(1, Math.min(31, parseInt(process.env.TRIAL_AUTO_DAYS || '7', 10) || 7));
// Created on or after AUTO_FROM (Firebase Auth's own record of sign-up).
function isNewAccount(user) {
  const t = Date.parse((user && user.metadata && user.metadata.creationTime) || '');
  return Number.isFinite(t) && Number.isFinite(AUTO_FROM) && t >= AUTO_FROM;
}

let D = null;   // { db, withUidLock, emailShell, appUrl, enforceDirectPlan, syncBrevoContact }
const MAX_PER_IP_DAY = Math.max(1, parseInt(process.env.TRIAL_MAX_PER_IP_DAY || '3', 10) || 3);
const T = () => D.db.collection('trials');
const DV = () => D.db.collection('trialDevices');
const IP = () => D.db.collection('trialIps');

// Throwaway inboxes (extend with TRIAL_BLOCKED_DOMAINS=a.com,b.net).
const DISPOSABLE = new Set(('mailinator.com,10minutemail.com,10minutemail.net,guerrillamail.com,guerrillamail.net,guerrillamail.org,guerrillamail.biz,guerrillamail.de,guerrillamailblock.com,grr.la,sharklasers.com,pokemail.net,spam4.me,'
  + 'yopmail.com,yopmail.net,yopmail.fr,temp-mail.org,temp-mail.io,tempmail.com,tempmail.net,tempmail.dev,tempmailo.com,tempmail.plus,tempr.email,tempinbox.com,temp-inbox.com,mytemp.email,'
  + 'trashmail.com,trashmail.de,trashmail.net,trash-mail.com,getnada.com,nada.email,dispostable.com,maildrop.cc,fakeinbox.com,fakemail.net,throwawaymail.com,mohmal.com,emailondeck.com,'
  + 'mintemail.com,mailnesia.com,moakt.com,moakt.cc,1secmail.com,1secmail.org,1secmail.net,esiix.com,wwjmp.com,xojxe.com,yoggm.com,burnermail.io,spamgourmet.com,emailfake.com,'
  + 'minuteinbox.com,inboxkitten.com,mailcatch.com,trbvm.com,dropmail.me,10mail.org,emltmp.com,mail.tm,mail.gw,tmpmail.org,tmpmail.net,tmpeml.com,disposablemail.com,'
  + 'mailpoof.com,mailsac.com,harakirimail.com,spambox.us,mvrht.net,cuvox.de,armyspy.com,dayrep.com,einrot.com,fleckens.hu,gustr.com,jourrapide.com,rhyta.com,superrito.com,teleworm.us,'
  + 'tempail.com,tempmailaddress.com,emailtemporanea.com,crazymailing.com,linshiyouxiang.net,bccto.me,chacuo.net,vomoto.com,laafd.com,ezztt.com,kzccv.com,qiott.com,'
  + 'getairmail.com,airmail.cc,anonbox.net,jetable.org,mailnull.com,meltmail.com,mt2015.com,nwytg.net,owlymail.com,rootfest.net,shitmail.me,spamfree24.org,zetmail.com,'
  + String(process.env.TRIAL_BLOCKED_DOMAINS || ''))
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
function disposable(addr) {
  const d = String(addr || '').trim().toLowerCase().split('@')[1] || '';
  if (!d) return false;
  if (DISPOSABLE.has(d)) return true;
  const parts = d.split('.');   // subdomains of a blocked domain, e.g. x.mailinator.com
  for (let i = 1; i < parts.length - 1; i++) if (DISPOSABLE.has(parts.slice(i).join('.'))) return true;
  return /(temp|tmp|trash|throwaway|disposable|fake|burner|10min|minute)[a-z0-9-]*mail/.test(d.split('.').slice(0, -1).join('.'));
}
const cleanDevice = (id) => /^[A-Za-z0-9_-]{8,64}$/.test(String(id || '')) ? String(id) : '';
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const K = () => D.db.collection('trialKeys');
const M = () => D.db.collection('trialMt5');

const isOpen = (now = Date.now()) => now >= OPEN_FROM && now < OPEN_UNTIL;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// The same mailbox under another spelling is the same person.
function emailKey(addr) {
  const at = String(addr || '').trim().toLowerCase().lastIndexOf('@');
  if (at < 1) return '';
  let local = String(addr).trim().toLowerCase().slice(0, at);
  let domain = String(addr).trim().toLowerCase().slice(at + 1);
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local && domain ? local + '@' + domain : '';
}
const emailHash = (addr) => sha('trial-email|' + emailKey(addr)).slice(0, 48);
// Same key the connect route uses for the account (platform|login|server).
const mt5Key = (platform, login, server) => sha(String(platform || 'mt5').toLowerCase() + '|' + String(login).trim() + '|' + String(server).trim().toLowerCase()).slice(0, 40);

const fullLive = (c) => !!c && c.trial === 'full' && c.subscribed === true && Number(c.expiresAt) > Date.now();
const futLive = (c) => Number((c && c.futTrialEndsAt) || 0) > Date.now();
const mt5Live = (c) => Number((c && c.mt5TrialEndsAt) || 0) > Date.now();
const fmt = (ms) => new Date(Number(ms)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Nairobi' });

// Has this account ever had access that was not a trial — paid, granted, comp?
async function everCustomer(uid, user) {
  const c = (user && user.customClaims) || {};
  if (access.isComp(user && user.email)) return true;
  if (c.trial !== 'full' && (c.subscribed || c.plan || c.expiresAt)) return true;
  const u = await D.db.collection('users').doc(uid).get();
  const sub = (u.exists && u.data().subscription) || null;
  if (sub && (sub.startedAt || sub.saleId || sub.provider || sub.comp || sub.status)) return true;
  const sales = await D.db.collection('gumroadSales').where('uid', '==', uid).limit(1).get();
  return !sales.empty;
}

// What the pricing card can offer this person right now.
//   { available, kind:'full'|'mt5', reason, days, until, auto, futures }
// reason when not available: closed · unverified · used · customer · no_email · active
// auto: a new account's trial (starts by itself, AUTO_DAYS, includes futures).
async function offerFor(uid, user) {
  user = user || await admin.auth().getUser(uid);
  const auto = isNewAccount(user);
  const out = { available: false, kind: 'full', days: auto ? AUTO_DAYS : TRIAL_DAYS, until: auto ? null : OPEN_UNTIL, auto, futures: auto };
  const c = user.customClaims || {};
  if (fullLive(c)) return Object.assign(out, { reason: 'active' });
  if (!auto && !isOpen()) return Object.assign(out, { reason: 'closed' });
  if (!user.email) return Object.assign(out, { reason: 'no_email' });
  if ((await T().doc(uid).get()).exists) return Object.assign(out, { reason: 'used' });
  if (await everCustomer(uid, user)) return Object.assign(out, { reason: 'customer' });
  if ((await K().doc(emailHash(user.email)).get()).exists) return Object.assign(out, { reason: 'used' });
  if (disposable(user.email)) return Object.assign(out, { reason: 'disposable' });
  if (user.emailVerified !== true) return Object.assign(out, { reason: 'unverified' });
  return Object.assign(out, { available: true, reason: null });
}

// Every device this account is known on: the one asking now, plus the devices
// recorded server-side at each sign-in (the client can't edit that list).
async function devicesOf(uid, deviceId) {
  const ids = new Set();
  const d = cleanDevice(deviceId); if (d) ids.add(d);
  try {
    const s = await D.db.collection('users').doc(uid).collection('private').doc('knownDevices').get();
    if (s.exists) Object.keys(s.data() || {}).slice(0, 25).forEach((k) => { const c = cleanDevice(k); if (c) ids.add(c); });
  } catch (e) {}
  return [...ids];
}

// Records the trial and the email key in one transaction: two tabs, two
// instances or a replayed request can never start a second one.
async function record(uid, user, kind, endsAt, ctx) {
  ctx = ctx || {};
  const now = Date.now();
  const tRef = T().doc(uid);
  const kRef = K().doc(emailHash(user.email));
  const devRefs = (ctx.devices || []).map((id) => DV().doc(sha('trial-device|' + id).slice(0, 48)));
  const ipRef = ctx.ip ? IP().doc(sha('trial-ip|' + ctx.ip).slice(0, 48)) : null;
  await D.db.runTransaction(async (tx) => {
    const [t, k, ...rest] = await Promise.all([tx.get(tRef), tx.get(kRef), ...devRefs.map((r) => tx.get(r)), ...(ipRef ? [tx.get(ipRef)] : [])]);
    const fail = (msg, code) => { const e = new Error(msg); e.status = code === 'trial_used' ? 409 : 403; e.code = code; throw e; };
    if (t.exists || k.exists) fail('This account has already had its free trial.', 'trial_used');
    const devSnaps = rest.slice(0, devRefs.length);
    if (devSnaps.some((d) => d.exists && d.data().uid !== uid)) fail('A free trial has already been used on this device. Choose a plan to continue.', 'trial_device_used');
    const ipSnap = ipRef ? rest[devRefs.length] : null;
    const today = dayKey(now);
    const ipN = ipSnap && ipSnap.exists && ipSnap.data().day === today ? Number(ipSnap.data().n || 0) : 0;
    if (ipRef && ipN >= MAX_PER_IP_DAY) fail('Too many free trials have been started from your network today. Please try again tomorrow.', 'trial_network_limit');
    tx.create(tRef, { uid, kind, startedAt: now, endsAt, days: ctx.days || TRIAL_DAYS, auto: !!ctx.auto, futures: !!ctx.futures,
                      emailHash: kRef.id, devices: devRefs.map((r) => r.id) });
    tx.create(kRef, { uid, kind, at: now });
    devRefs.forEach((r, i) => { if (!devSnaps[i].exists) tx.create(r, { uid, kind, at: now }); });
    if (ipRef) tx.set(ipRef, { day: today, n: ipN + 1, at: now });
  });
}
async function unrecord(uid, user) {
  const t = await T().doc(uid).get().catch(() => null);
  const devs = (t && t.exists && t.data().devices) || [];
  await T().doc(uid).delete().catch(() => {});
  await K().doc(emailHash(user.email)).delete().catch(() => {});
  for (const id of devs) await DV().doc(id).delete().catch(() => {});
}

// Start the full trial (pricing card → POST /api/trial/start).
async function startFull(uid, ctx) {
  ctx = ctx || {};
  return D.withUidLock(uid, async () => {
    const user = await admin.auth().getUser(uid);
    const offer = await offerFor(uid, user);
    if (!offer.available) {
      const msg = {
        closed: 'The free trial offer has closed.',
        unverified: 'Verify your email address to start your free trial.',
        disposable: 'Temporary email addresses can’t start a free trial. Sign up with the email address you use every day.',
        used: 'This account has already had its free trial.',
        customer: 'The free trial is for new members.',
        no_email: 'Add an email address to your account to start a free trial.',
        active: 'Your free trial is already running.',
      }[offer.reason] || 'The free trial is not available for this account.';
      const e = new Error(msg); e.status = offer.reason === 'active' ? 409 : 403; e.code = 'trial_' + offer.reason; throw e;
    }
    const days = offer.days || TRIAL_DAYS;
    const endsAt = Date.now() + days * DAY;
    await record(uid, user, 'full', endsAt, { devices: await devicesOf(uid, ctx.deviceId), ip: String(ctx.ip || '').slice(0, 64),
                                              days, auto: !!offer.auto, futures: !!offer.futures });
    try {
      const claims = Object.assign({}, user.customClaims || {}, {
        subscribed: true, plan: 'essential', expiresAt: endsAt,
        trial: 'full', trialEndsAt: endsAt, mt5TrialEndsAt: endsAt,
        ...(offer.futures ? { futTrialEndsAt: endsAt } : {}),
      });
      await admin.auth().setCustomUserClaims(uid, claims);
    } catch (e) {
      await unrecord(uid, user);
      throw e;
    }
    console.log('[trial]', offer.auto ? 'new-account' : 'full', 'trial started for', uid, 'until', new Date(endsAt).toISOString());
    if (D.syncBrevoContact) D.syncBrevoContact(uid, { force: true }).catch(() => {});
    return { endsAt, days, auto: !!offer.auto, futures: !!offer.futures };
  });
}

// A new account's trial, started by /api/subscribe/me the first time the app
// opens. Returns null when the account is not a new one (nothing to do), else
// { started:true, endsAt, days } or { started:false, reason | code, error }.
async function autoStart(uid, ctx) {
  const user = await admin.auth().getUser(uid);
  if (!isNewAccount(user)) return null;
  const c = user.customClaims || {};
  if (c.trial || access.claimActive(c)) return null;   // had one, or already has access
  const offer = await offerFor(uid, user);
  if (!offer.available) return { started: false, reason: offer.reason };
  try {
    return Object.assign({ started: true }, await startFull(uid, ctx));
  } catch (e) {
    if (!e.code) console.warn('[trial] auto start', uid + ':', e.message);
    return { started: false, code: e.code || 'trial_error', error: e.code ? e.message : 'Could not start your free trial.' };
  }
}

// Can this active Essential subscriber start the MT5 trial now?
async function mt5OfferFor(uid, user, a) {
  user = user || await admin.auth().getUser(uid);
  a = a || await access.accessFor(uid, null);
  const c = user.customClaims || {};
  const out = { available: false, kind: 'mt5', days: TRIAL_DAYS, until: OPEN_UNTIL };
  if (!a.active) return Object.assign(out, { reason: 'inactive' });
  if (access.isPro(a)) return Object.assign(out, { reason: 'pro' });
  if (mt5Live(c)) return Object.assign(out, { reason: 'active', endsAt: Number(c.mt5TrialEndsAt) });
  if (c.mt5TrialEndsAt) return Object.assign(out, { reason: 'used', endsAt: Number(c.mt5TrialEndsAt) });
  if (!isOpen()) return Object.assign(out, { reason: 'closed' });
  if (access.isComp(user.email) || !user.email) return Object.assign(out, { reason: 'used' });
  if ((await T().doc(uid).get()).exists) return Object.assign(out, { reason: 'used' });
  if ((await K().doc(emailHash(user.email)).get()).exists) return Object.assign(out, { reason: 'used' });
  if (user.emailVerified !== true) return Object.assign(out, { reason: 'unverified' });
  return Object.assign(out, { available: true, reason: null });
}

async function startMt5(uid) {
  return D.withUidLock(uid, async () => {
    const user = await admin.auth().getUser(uid);
    const offer = await mt5OfferFor(uid, user);
    if (!offer.available) return null;
    const endsAt = Date.now() + TRIAL_DAYS * DAY;
    await record(uid, user, 'mt5', endsAt);
    try {
      const fresh = await admin.auth().getUser(uid);   // the lock is in-process only; never overwrite a grant
      await admin.auth().setCustomUserClaims(uid, Object.assign({}, fresh.customClaims || {}, { mt5TrialEndsAt: endsAt }));
    } catch (e) { await unrecord(uid, user); throw e; }
    console.log('[trial] MT5 trial started for', uid, 'until', new Date(endsAt).toISOString());
    return { endsAt, days: TRIAL_DAYS };
  });
}

// An MT5 login can auto-sync on a free trial for ONE person. Read-only check
// first (so a refused login never burns a trial), then claim() records it.
async function mt5LoginFree(ownerUid, platform, login, server) {
  const s = await M().doc(mt5Key(platform, login, server)).get();
  return !s.exists || s.data().uid === ownerUid;
}
async function claimMt5Login(ownerUid, platform, login, server) {
  const ref = M().doc(mt5Key(platform, login, server));
  return D.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (s.exists) return s.data().uid === ownerUid;
    tx.create(ref, { uid: ownerUid, at: Date.now() });
    return true;
  });
}

// What /api/subscribe/me reports about trials for this person.
async function statusFor(uid, user, a) {
  const c = user.customClaims || {};
  const out = {};
  if (c.trial === 'full') {
    const ends = Number(c.trialEndsAt || c.expiresAt || 0);
    out.trial = { kind: 'full', endsAt: ends, active: fullLive(c), daysLeft: Math.max(0, Math.ceil((ends - Date.now()) / DAY)),
                  futures: futLive(c), futuresEndsAt: Number(c.futTrialEndsAt) || null };
  } else if (c.mt5TrialEndsAt) {
    const ends = Number(c.mt5TrialEndsAt);
    out.trial = { kind: 'mt5', endsAt: ends, active: ends > Date.now() && !!a.active, daysLeft: Math.max(0, Math.ceil((ends - Date.now()) / DAY)) };
  }
  if (!a.active) {
    if (c.trial === 'full') out.trialEnded = true;
    else out.trialOffer = await offerFor(uid, user).catch(() => null);
  } else if (!access.isPro(a) && c.trial !== 'full' && !c.mt5TrialEndsAt) {
    out.mt5TrialOffer = await mt5OfferFor(uid, user, a).catch(() => null);
  }
  return out;
}

// ── Reminder emails ────────────────────────────────────────────────────
// 3 days before the end, the day before, and once it has ended. Each send is
// claimed in a transaction first, so a sweep on two instances (or the lazy
// check on app load racing the sweep) still emails once.
async function claimSend(ref, field) {
  return D.db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (!s.exists || s.data()[field]) return false;
    tx.update(ref, { [field]: Date.now() });
    return true;
  });
}

function mailFor(kind, stage, endsAt, t) {
  t = t || {};
  const when = fmt(endsAt);
  const pay = D.appUrl + '/payment';
  if (kind === 'full') {
    if (stage === 'ended') return {
      subject: 'Your ETW Journal free trial has ended',
      html: D.emailShell('Your free trial has ended',
        `<p>Your ${Number(t.days) || TRIAL_DAYS}-day free trial ended on <b>${when}</b>.</p>
         <p>Every trade, note and playbook you added is saved. Choose a plan and your journal opens exactly where you left it.</p>`,
        'Choose a plan', pay),
    };
    const left = stage === 'd1' ? 'tomorrow' : 'in 3 days';
    return {
      subject: 'Your ETW Journal free trial ends ' + left,
      html: D.emailShell('Your free trial ends ' + left,
        `<p>Your free trial of ETW Journal ends on <b>${when}</b>.</p>
         <p>To keep journalling, syncing your ${t.futures ? 'MT5 and futures' : 'MT5'} accounts and reviewing your stats without a break, choose a plan before then. Nothing you have logged is lost either way.</p>`,
        'Choose a plan', pay),
    };
  }
  if (stage === 'ended') return {
    subject: 'Your MT5 auto-sync trial has ended',
    html: D.emailShell('Your MT5 auto-sync trial has ended',
      `<p>Your free MT5 auto-sync trial ended on <b>${when}</b>. Your Essential plan carries on as before, and the trades already synced stay in your journal.</p>
       <p>Upgrade to Pro and auto-sync picks up again by itself — no need to reconnect. EA Live Sync and history import remain part of Essential.</p>`,
      'See Pro', pay),
  };
  const left = stage === 'd1' ? 'tomorrow' : 'in 3 days';
  return {
    subject: 'Your MT5 auto-sync trial ends ' + left,
    html: D.emailShell('MT5 auto-sync trial ends ' + left,
      `<p>Your free MT5 auto-sync trial ends on <b>${when}</b>. After that your Essential plan carries on, and linked MT5 accounts stop syncing on their own.</p>
       <p>Upgrade to Pro before then to keep auto-sync running without a gap.</p>`,
      'See Pro', pay),
  };
}

// Has the person moved past the trial (so a reminder would be noise)?
function converted(kind, user) {
  const c = user.customClaims || {};
  if (kind === 'full') return c.trial !== 'full' && c.subscribed === true;   // paid: the grant drops the trial claim
  const p = String(c.plan || '').toLowerCase();
  return c.subscribed === true && Number(c.expiresAt) > Date.now() && (p === 'pro' || p === 'ultra');
}

async function remindOne(doc) {
  const t = doc.data() || {};
  const now = Date.now();
  const left = Number(t.endsAt) - now;
  let stage = null, field = null;
  if (left <= 0) { if (left > -3 * DAY) { stage = 'ended'; field = 'mailEndedAt'; } }
  else if (left <= 1 * DAY) { stage = 'd1'; field = 'mailD1At'; }
  else if (left <= 3 * DAY) { stage = 'd3'; field = 'mailD3At'; }
  if (!stage || t[field]) return false;
  // The 3-day note is pointless once the 1-day one is due.
  if (stage === 'd3' && t.mailD1At) return false;
  let user;
  try { user = await admin.auth().getUser(doc.id); } catch (e) { return false; }
  if (!user.email || converted(t.kind, user)) {
    if (!t.convertedAt && user.email && converted(t.kind, user)) await doc.ref.update({ convertedAt: now }).catch(() => {});
    return false;
  }
  if (!(await claimSend(doc.ref, field))) return false;
  if (stage === 'd1' && !t.mailD3At) await doc.ref.update({ mailD3At: now }).catch(() => {});
  const m = mailFor(t.kind, stage, t.endsAt, t);
  const ok = await email.sendEmail({ to: user.email, toName: user.displayName || '', subject: m.subject, html: m.html });
  if (!ok) await doc.ref.update({ [field]: admin.firestore.FieldValue.delete() }).catch(() => {});   // try again next sweep
  return ok;
}

// Every trial ending within 3 days, or ended in the last 3. Range on one
// field, so the automatic single-field index covers it.
async function sweep() {
  if (!email.configured()) return { skipped: 'email_not_configured' };
  const now = Date.now();
  const snap = await T().where('endsAt', '>=', now - 3 * DAY).where('endsAt', '<=', now + 3 * DAY).limit(500).get();
  let sent = 0;
  for (const doc of snap.docs) {
    try { if (await remindOne(doc)) sent++; } catch (e) { console.warn('[trial] reminder', doc.id + ':', e.message); }
  }
  // When a full trial ends, linked MT5 accounts are paused by the hosted
  // worker's own plan check; this only makes the status update immediate.
  for (const doc of snap.docs) {
    const t = doc.data() || {};
    if (Number(t.endsAt) <= now && !t.enforcedAt && D.enforceDirectPlan) {
      await doc.ref.update({ enforcedAt: now }).catch(() => {});
      D.enforceDirectPlan(doc.id).catch(() => {});
    }
  }
  if (sent) console.log('[trial] reminder emails sent:', sent);
  return { checked: snap.size, sent };
}
async function remindLazy(uid) {
  const doc = await T().doc(uid).get();
  if (doc.exists) await remindOne(doc);
}

function init(deps) {
  D = deps;
  // Reminders also go out without any external cron configured.
  setTimeout(() => { sweep().catch((e) => console.warn('[trial] sweep:', e.message)); }, 60 * 1000);
  setInterval(() => { sweep().catch((e) => console.warn('[trial] sweep:', e.message)); }, 2 * 60 * 60 * 1000);
}

module.exports = {
  init, isOpen, offerFor, disposable, startFull, autoStart, isNewAccount, mt5OfferFor, startMt5, mt5LoginFree, claimMt5Login,
  statusFor, sweep, remindLazy, emailKey, mt5Live, fullLive, futLive, TRIAL_DAYS, OPEN_FROM, OPEN_UNTIL, AUTO_FROM, AUTO_DAYS,
};
