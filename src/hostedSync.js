// Hosted MT5 sync: our own worker (MT5 under Wine, ~/Desktop/wine) in place of
// MetaApi. The user enters login + investor password + server once. We store
// the password encrypted, mint an EA key for the account, and the worker pulls
// jobs from /api/worker/jobs, logs MT5 in, lets the ETW EA post closed trades
// to /api/mt5/trades, and reports back to /api/worker/report.
//
// One doc per linked account in the backend-only `mt5Hosted` collection
// (doc id `${uid}_${accountKey}`; firestore.rules denies clients everything not
// listed). User-facing status lives where MT5 Direct always kept it:
// users/{uid}.mt5DirectAccounts[accountKey] (+ the mt5Direct mirror), with
// engine: 'hosted' so the MetaApi scheduler and Pro sweep leave it alone.
//
// Scheduling is a single `dueAt` per account. The worker claims the most
// overdue accounts, holds a short lease on each, and the report sets the next
// dueAt from how active the account is. "Sync now" sets dueAt to 0.
const crypto = require('crypto');
const store = require('./store');
const mt5 = require('./mt5sync');
const mt5ea = require('./connectors/mt5ea');
const access = require('./access');
const { marketClosed } = require('./tokens');

const COL = 'mt5Hosted';
const MIN = 60 * 1000;
// A run is up to 5 min, but a worker that doesn't find the server as typed
// retries up to two other spellings ("Server2" -> "Server 2") after a broker
// search, all inside one lease.
const LEASE_MS = 25 * MIN;
const ACTIVE_EVERY = 15 * MIN;            // trades in the last 24h, or positions open
const IDLE_EVERY = 60 * MIN;
const DORMANT_EVERY = 6 * 60 * MIN;       // nothing for 14 days
const RETRY_EVERY = 10 * MIN;             // worker-side failure (timeout, EA didn't start)
// HOSTED_SYNC_NOW_COOLDOWN_MIN on Render overrides the wait between "Sync now"
// presses (0 = none, e.g. while testing). Remove it to go back to 60.
const cooldownMin = String(process.env.HOSTED_SYNC_NOW_COOLDOWN_MIN || '').trim() === '' ? NaN : Number(process.env.HOSTED_SYNC_NOW_COOLDOWN_MIN);
const SYNC_NOW_COOLDOWN = (Number.isFinite(cooldownMin) && cooldownMin >= 0 ? cooldownMin : 60) * MIN;
const MAX_LOGIN_FAILS = 3;                // then stop until the user re-enters details
// An account that has never synced and keeps failing on our side is almost
// always mis-typed details MT5 cannot even try (e.g. a server name in the
// broker's list but not for this login): after a day of tries, retry only
// twice a day so it stops taking worker time from accounts that work.
// Reconnecting resets the count; "Sync now" still runs it at once.
const SLOW_AFTER = 24;
const SLOW_EVERY = 12 * 60 * MIN;

const ref = (id) => store.db.collection(COL).doc(id);
const docId = (uid, accountKey) => uid + '_' + accountKey;

// ── Credentials (AES-256-GCM, key in MT5_CRED_KEY) ─────────────────────────
// The doc id is bound in as associated data, so a ciphertext copied onto
// another account's doc fails to decrypt instead of logging in as the victim.
function credKey() {
  const raw = String(process.env.MT5_CRED_KEY || '').trim();
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) {
    const e = new Error('MT5_CRED_KEY is not set (32 bytes, hex or base64).'); e.status = 503; throw e;
  }
  return buf;
}
const configured = () => { try { credKey(); return true; } catch (e) { return false; } };

function encrypt(text, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', credKey(), iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
}

function decrypt(box, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', credKey(), Buffer.from(box.iv, 'base64'));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]).toString('utf8');
}

// ── User actions ───────────────────────────────────────────────────────────
// Re-linking the same account (new password, say) keeps its EA key, so the
// worker's on-disk sent-ticket list and the journal's dedup stay valid.
async function link(uid, { accountKey, login, password, server, platform, journalAccountId }) {
  server = await canonicalServer(server).catch(() => server);
  const id = docId(uid, accountKey);
  const prev = await ref(id).get();
  const old = prev.exists ? prev.data() : null;
  const eaKey = (old && old.eaKey && (old.journalAccountId || '') === (journalAccountId || ''))
    ? old.eaKey
    : await mt5ea.registerHosted(uid, journalAccountId, accountKey);
  if (old && old.eaKey && old.eaKey !== eaKey) await mt5ea.revoke(old.eaKey).catch(() => {});
  await ref(id).set({
    uid, accountKey, login: String(login), server: String(server), platform: platform === 'mt4' ? 'mt4' : 'mt5',
    journalAccountId: journalAccountId || '', eaKey,
    cred: encrypt(password, id),
    dueAt: 0, leaseUntil: 0, leaseId: null, loginFails: 0, workerFails: 0,
    everSynced: !!(old && old.everSynced), lastActivityAt: (old && old.lastActivityAt) || 0,
    createdAt: (old && old.createdAt) || Date.now(), updatedAt: Date.now(),
  });
  await mt5.setStatus(uid, {
    status: 'connecting', engine: 'hosted', platform: platform === 'mt4' ? 'mt4' : 'mt5',
    login: String(login), server: String(server), journalAccountId: journalAccountId || '',
    error: null, errorCode: null, masterPassword: null, syncing: false, queuedAt: Date.now(), metaApiAccountId: null, stuck: null,
  }, accountKey);
  return { ok: true };
}

// Deletes the stored password and the account's EA key. Trades stay.
async function unlink(uid, accountKey) {
  const snap = await ref(docId(uid, accountKey)).get();
  if (!snap.exists) return false;
  await mt5ea.revoke(snap.data().eaKey).catch(() => {});
  await ref(docId(uid, accountKey)).delete();
  return true;
}

async function syncNow(uid, accountKey) {
  return store.db.runTransaction(async (tx) => {
    const r = ref(docId(uid, accountKey));
    const snap = await tx.get(r);
    if (!snap.exists) { const e = new Error('This account is not linked.'); e.status = 404; throw e; }
    const d = snap.data();
    const wait = (d.syncNowAt || 0) + SYNC_NOW_COOLDOWN - Date.now();
    if (wait > 0) {
      const e = new Error('You can sync this account again in ' + Math.ceil(wait / MIN) + ' min.');
      e.status = 429; e.retryInMin = Math.ceil(wait / MIN); throw e;
    }
    if (d.loginFails >= MAX_LOGIN_FAILS) {
      const e = new Error('The broker rejected these details. Re-enter your login, investor password and server.');
      e.status = 409; throw e;
    }
    tx.update(r, { dueAt: 0, syncNowAt: Date.now() });
    return { ok: true };
  });
}

const isHosted = (status) => !!status && status.engine === 'hosted';

// After a plan change: put the user's held accounts back in the queue now
// rather than at the next daily re-check. claim() applies the new plan, so a
// downgrade holds the extra accounts on the same pass.
async function recheck(uid) {
  const snap = await store.db.collection(COL).where('uid', '==', uid).get();
  const now = Date.now();
  await Promise.all(snap.docs
    .filter((d) => (d.data().loginFails || 0) < MAX_LOGIN_FAILS && d.data().dueAt > now)
    .map((d) => d.ref.update({ dueAt: now })));
}

// One-time healer for accounts the old code bricked on 'unknown_server'
// (dueAt pushed to forever, loginFails maxed). Puts them back in the worker's
// queue at boot so they get the retrying behaviour in report() below without
// the user having to re-enter anything.
async function healUnknownServer() {
  try {
    const snap = await store.db.collection(COL).where('lastResult', '==', 'unknown_server').get();
    const now = Date.now();
    let n = 0;
    for (const doc of snap.docs) {
      // Everything waiting on unknown_server goes now: the worker tries other
      // spellings of the name since this release ("Server2" -> "Server 2").
      if ((doc.data().dueAt || 0) > now) { await doc.ref.update({ dueAt: now, loginFails: 0, unknownServerRuns: Math.min(doc.data().unknownServerRuns || 1, 1) }); n++; }
    }
    if (n) console.log('[hosted] re-queued', n, 'account(s) previously stuck on unknown_server');
  } catch (e) { console.warn('[hosted] healUnknownServer:', e.message); }
}

// ── Worker side ────────────────────────────────────────────────────────────
// Plan check per user, cached for one claim call. Auto-sync is Pro (or a live
// December MT5 trial, see src/trial.js): Pro
// syncs up to three linked accounts (oldest first); Essential and a lapsed plan
// hold every account (password kept) and re-check once a day, or at once on
// an upgrade (recheck()).
async function planFor(uid, cache) {
  if (cache.has(uid)) return cache.get(uid);
  let p;
  try {
    const a = await access.accessFor(uid, null);
    // A free trial that has run out says so, rather than "renew" / "Pro feature".
    const trialOver = !!a.mt5TrialEndsAt && a.mt5TrialEndsAt <= Date.now();
    if (!a.active) p = { ok: false, reason: a.trial === 'full' ? 'trial_ended' : 'subscription_required' };
    else if (!access.mt5Allowed(a)) p = { ok: false, reason: trialOver ? 'mt5_trial_ended' : 'pro_required' };
    else {
      const limit = 3;
      const mine = await store.db.collection(COL).where('uid', '==', uid).get();
      const allowed = mine.docs.map((d) => d.data())
        .sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0))
        .slice(0, limit).map((d) => d.accountKey);
      p = { ok: true, allowed, pro: access.isPro(a) };
    }
  } catch (e) { p = { ok: false, reason: 'unknown' }; }
  cache.set(uid, p);
  return p;
}

// The EA on the worker remembers the deals it has posted per MT5 LOGIN
// (Common\Files\ETW_sent_<login>.txt), not per sync key. A login linked to a
// second journal account (an independent account, or after moving it) found
// every deal "already sent" and the new account stayed empty. The worker now
// keeps one list per job; this says which job inherits the login's old list:
// the oldest link of that login that has actually received trades. Every other
// link starts empty and gets the full history (the push path dedups per
// journal account, so nothing is written twice).
async function ownsSentList(d, cache) {
  const login = String(d.login || '');
  if (!cache.has(login)) {
    const s = await store.db.collection(COL).where('login', '==', login).get();
    cache.set(login, s.docs.map((x) => ({ id: x.id, created: x.data().createdAt || 0, active: (x.data().lastActivityAt || 0) > 0 })));
  }
  const first = cache.get(login).filter((x) => x.active).sort((a, b) => a.created - b.created)[0];
  return !!first && first.id === docId(d.uid, d.accountKey);
}

const HOLD_MSG = {
  subscription_required: 'Sync is paused because your subscription is not active. It resumes automatically when you renew.',
  pro_required: 'Auto-sync is a Pro feature. Upgrade to Pro and syncing resumes automatically — no need to reconnect. Your imported trades are safe.',
  plan_limit: 'Pro syncs up to 3 MT5 accounts. Disconnect another account to sync this one.',
  trial_ended: 'Your free trial has ended, so sync is paused. Choose a plan and it resumes automatically — no need to reconnect. Your imported trades are safe.',
  mt5_trial_ended: 'Your free MT5 auto-sync trial has ended. Upgrade to Pro and syncing resumes automatically — no need to reconnect. Your imported trades are safe.',
};

// Claim up to `max` due accounts for this worker. Each is leased in its own
// transaction, so two workers polling at once never get the same account.
async function claim(workerId, max) {
  max = Math.min(Math.max(1, Number(max) || 1), 10);
  const now = Date.now();
  const snap = await store.db.collection(COL).where('dueAt', '<=', now).orderBy('dueAt').limit(max * 4).get();
  const plans = new Map();
  const owners = new Map();
  const jobs = [];
  for (const doc of snap.docs) {
    if (jobs.length >= max) break;
    const d = doc.data();
    if ((d.leaseUntil || 0) > now) continue;

    const plan = await planFor(d.uid, plans);
    if (plan.reason === 'unknown') continue;
    const hold = !plan.ok ? plan.reason : (!plan.allowed.includes(d.accountKey) ? 'plan_limit' : null);
    if (hold) {
      await doc.ref.update({ dueAt: now + 24 * 60 * MIN });
      await mt5.setStatus(d.uid, { status: 'paused', pausedReason: hold, error: HOLD_MSG[hold] }, d.accountKey).catch(() => {});
      continue;
    }

    const leaseId = crypto.randomBytes(8).toString('hex');
    const got = await store.db.runTransaction(async (tx) => {
      const s = await tx.get(doc.ref);
      if (!s.exists || (s.data().leaseUntil || 0) > Date.now() || s.data().dueAt > Date.now()) return false;
      tx.update(doc.ref, { leaseUntil: Date.now() + LEASE_MS, leaseId, leasedBy: String(workerId || '').slice(0, 64) });
      return true;
    });
    if (!got) continue;
    let password;
    try { password = decrypt(d.cred, doc.id); }
    catch (e) {
      console.error('[hosted] cannot decrypt', doc.id, '-', e.message);
      await doc.ref.update({ dueAt: now + 24 * 60 * MIN, leaseUntil: 0 });
      await mt5.setStatus(d.uid, { status: 'error', error: 'Please re-enter your investor password to resume sync.' }, d.accountKey).catch(() => {});
      continue;
    }
    const seedSent = await ownsSentList(d, owners).catch(() => true);
    jobs.push({
      jobId: doc.id, leaseId, login: d.login, server: d.server, platform: d.platform,
      password, syncKey: d.eaKey, seedSent,
      // Read the whole deal history until this link has received a trade
      // (a first run on a fresh terminal can come back before MT5 has
      // downloaded the account's history).
      fullScan: !d.everSynced || !(d.lastActivityAt > 0),
      pro: !!plan.pro,                      // the worker keeps live terminals for Pro accounts first
    });
    // Lets the journal show "Syncing now…" for every run, not just the first.
    // A first import that has already failed keeps its error on screen while
    // it retries — resetting it to "connecting" made the card say "Importing…"
    // forever and hid the reason.
    const failing = !d.everSynced && ((d.workerFails || 0) >= 2 || (d.loginFails || 0) > 0 || (d.unknownServerRuns || 0) > 0);
    const run = (d.everSynced || failing) ? { syncing: true, syncStartedAt: now } : { status: 'connecting', syncing: true, syncStartedAt: now };
    await mt5.setStatus(d.uid, run, d.accountKey).catch(() => {});
  }
  return jobs;
}

// ── Weekend traders ────────────────────────────────────────────────────────
// Crypto CFDs trade through the weekend, so an account that has closed a
// trade on a weekend recently keeps its normal schedule then. closeTime comes
// from the EA in broker server time ("2026.10.24 14:05:00", usually UTC+0..+3).
// Saturday always counts; Sunday only before 20:00, since on a UTC-clocked
// server forex trades can close from Sunday ~21:00 once the market reopens.
const WEEKEND_TRADER_FOR = 30 * 24 * 60 * MIN;

function weekendCloseAt(closeTime) {
  const m = /^(\d{4})[.-](\d{2})[.-](\d{2})[ T](\d{2})/.exec(String(closeTime || ''));
  if (!m) return 0;
  const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]);
  const day = new Date(at).getUTCDay();
  return (day === 6 || (day === 0 && +m[4] < 20)) ? at : 0;
}

// Called from the EA push path with the trades it just wrote for a hosted key.
async function noteWeekendTrades(uid, accountKey, trades) {
  const latest = Math.max(0, ...trades.map((t) => weekendCloseAt(t.closeTime)));
  if (!latest || latest < Date.now() - WEEKEND_TRADER_FOR) return;
  const r = ref(docId(uid, accountKey));
  await store.db.runTransaction(async (tx) => {
    const s = await tx.get(r);
    if (s.exists && (s.data().lastWeekendTradeAt || 0) < latest) tx.update(r, { lastWeekendTradeAt: latest });
  });
}

const tradesWeekends = (d, now) => (d.lastWeekendTradeAt || 0) > now - WEEKEND_TRADER_FOR;

function nextDue(d, now) {
  const quiet = now - (d.lastActivityAt || d.createdAt || now);
  let every = IDLE_EVERY;
  if (d.openPositions > 0 || quiet < 24 * 60 * MIN) every = ACTIVE_EVERY;
  else if (quiet > 14 * 24 * 60 * MIN) every = DORMANT_EVERY;
  let due = now + every;
  // Weekend: one run after the Friday close collects the last trades; then
  // nothing until the market reopens, unless the account trades weekends.
  if (marketClosed(now) && !tradesWeekends(d, now)) {
    due = now + 60 * MIN;
    while (marketClosed(due)) due += 60 * MIN;
  }
  return due;
}

const BAD_PASSWORD_MSG = 'The broker says this login or investor password is wrong. Check them in MT5 and connect again.';
const UNKNOWN_SERVER_MSG = (server, near) => 'We could not find a broker server called "' + server + '" in MT5’s directory yet. '
  + (near.length ? 'Did you mean ' + near.map((n) => '"' + n + '"').join(' or ') + '? ' : '')
  + 'We also tried it with and without a space before the number. Copy the server name exactly as MT5 shows it, spaces included (File → Login to Trade Account, e.g. "FundedNext-Server 2"), and connect again — '
  + 'or, if the name is already exact (new prop-firm servers can take a while to appear in the directory), no action is needed: we keep checking every few hours and will connect as soon as it answers.';
// An account that keeps failing on our side gets a plain reason on its card
// (status.stuck), instead of an old "Synced 3h ago" that looks fine. The
// worker's detail says what went wrong; cleared by the next good sync.
const STUCK_AFTER = 3;
function stuckReason(result, detail) {
  const d = String(detail || '').toLowerCase();
  if (result === 'not_connected') return 'broker_unreachable';
  if (result === 'wrong_account') return 'worker';
  if (result === 'send_failed') return 'save_failed';
  if (/ea never started|chart symbol/.test(d)) return 'symbols';
  if (/hung at start-up/.test(d)) return 'no_login';
  if (/did not finish synchroniz/.test(d)) return 'broker_slow';
  return 'other';
}
const STUCK_MSG = {
  broker_unreachable: (s) => 'Your broker\'s server "' + s + '" is not answering. We keep retrying automatically. If your broker moved your account to a new server, disconnect and connect again with the new server name.',
  symbols: () => 'We are matching your broker\'s symbol names for this account. Sync retries automatically — no action needed.',
  broker_slow: () => 'Your broker is slow to send this account\'s data. We keep retrying automatically — no action needed.',
  save_failed: () => 'Trades were found but could not be saved. We are looking into it — no action needed.',
  no_login: (s) => 'MetaTrader opened but never tried to log in to "' + s + '". This usually means the server name or login number does not match your account. Check both exactly as shown in MetaTrader (File → Login to Trade Account) or in your broker\'s welcome email, then disconnect and connect again.',
  worker: (s) => 'Our sync server could not open MetaTrader for the server "' + s + '". We are looking into it and keep retrying automatically — no action needed.',
  other: () => 'This account has not synced in the last few tries. We keep retrying automatically. If it lasts more than a day, please contact support.',
};
function stuckStatus(result, detail, server, fails, since) {
  const reason = stuckReason(result, detail);
  return { reason, fails, since: since || Date.now(), message: STUCK_MSG[reason](server) };
}

const UNREACHABLE_MSG = (server) => 'We cannot reach the broker server "' + server + '" right now. We will keep trying — no action needed.';

// "Did you mean": servers other accounts have synced from, close to what the
// user typed. Spaces, dashes and case are ignored, so "Atlasfunded" finds
// "AtlasFunded-Server" and "FundedNext-Server2" finds "FundedNext-Server 2".
const squash = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
async function suggestServers(server) {
  const typed = squash(server);
  if (!typed) return [];
  const snap = await store.db.collection(COL).where('everSynced', '==', true).get();
  // Only the exact string is left out: a known name that differs only in
  // spaces or case ("FundedNext-Server 2" for "FundedNext-Server2") is the
  // best suggestion there is, so it ranks first.
  const exact = String(server || '').trim();
  const names = [...new Set(snap.docs.map((d) => d.data().server).filter((n) => n && n !== exact))];
  return names
    .map((n) => {
      const k = squash(n);
      const close = k.startsWith(typed) || typed.startsWith(k);
      return { n, d: k === typed ? -1 : close ? 0 : editDistance(typed, k) };
    })
    .filter((x) => x.d <= Math.max(2, Math.floor(typed.length / 6)))
    .sort((x, y) => x.d - y.d || x.n.length - y.n.length)
    .slice(0, 2)
    .map((x) => x.n);
}

// At connect time: if a server some account has synced from (or the shared
// server directory) differs from what the user typed only in spaces, dashes
// or case, store that exact spelling — MT5 matches server names exactly.
async function canonicalServer(server) {
  const typed = squash(server);
  if (!typed) return server;
  const synced = await store.db.collection(COL).where('everSynced', '==', true).get();
  const counts = new Map();
  for (const doc of synced.docs) {
    const n = doc.data().server;
    if (n && squash(n) === typed) counts.set(n, (counts.get(n) || 0) + 1);
  }
  if (!counts.size) {
    const dir = await store.db.collection('mt5ServerDirectory').doc('all').get();
    const map = (dir.exists && dir.data().servers) || {};
    for (const k of Object.keys(map)) {
      const n = map[k] && map[k].name;
      if (n && squash(n) === typed) counts.set(n, (counts.get(n) || 0) + (Number(map[k].n) || 1));
    }
  }
  if (!counts.size) return server;
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  if (best !== server) console.log('[hosted] server name corrected:', JSON.stringify(server), '->', JSON.stringify(best));
  return best;
}

// result: done | send_failed | not_connected | unknown_server | ea_failed | timeout
// access: which password the terminal logged in with — 'investor' (read-only,
// what we ask for) or 'trading' (the master password). '' when unknown.
async function report(workerId, { jobId, leaseId, result, sent, failed, openPositions, durationMs, detail, access, live, server }) {
  const r = ref(String(jobId || ''));
  const snap = await r.get();
  if (!snap.exists) return { ok: true, gone: true };          // unlinked mid-run
  const d = snap.data();
  if (d.leaseId !== leaseId) { const e = new Error('Lease expired or not yours.'); e.status = 409; throw e; }
  const now = Date.now();
  sent = Math.max(0, Number(sent) || 0);
  const patch = { leaseUntil: 0, leaseId: null, lastRunAt: now, lastResult: String(result || ''), lastDurationMs: Number(durationMs) || null };
  let status = null;

  // The worker logged in with another spelling of the stored server name
  // ("FundedNext-Server 2" for "FundedNext-Server2"): keep the one MT5
  // accepted. Only spacing/dash/case may differ, so it can't point elsewhere.
  const fixedServer = (result === 'done' || result === 'send_failed') && server
    && String(server) !== d.server && String(server).length <= 128 && squash(server) === squash(d.server)
    ? String(server) : null;
  if (fixedServer) {
    patch.server = fixedServer;
    console.log('[hosted]', jobId.slice(0, 8) + '…', 'server corrected:', JSON.stringify(d.server), '->', JSON.stringify(fixedServer));
  }

  if (result === 'done' && !d.everSynced && sent === 0 && !(Number(openPositions) > 0) && (d.emptyRuns || 0) < 2) {
    // First sync came back empty. A terminal that has just logged in to an
    // account for the first time often has not downloaded its deal history
    // yet, so "0 trades" here is not proof the account is empty. Try again
    // soon instead of calling it synced and waiting 15 minutes.
    patch.emptyRuns = (d.emptyRuns || 0) + 1;
    patch.loginFails = 0; patch.workerFails = 0; patch.unknownServerRuns = 0;
    patch.dueAt = now + 3 * MIN;
    status = { status: 'connecting', syncing: false, error: null, loadingHistory: true, live: false };
  } else if (result === 'done') {
    patch.loginFails = 0; patch.workerFails = 0; patch.unknownServerRuns = 0; patch.everSynced = true; patch.lastSyncAt = now;
    patch.openPositions = Math.max(0, Number(openPositions) || 0);
    if (sent > 0) patch.lastActivityAt = now;
    patch.dueAt = nextDue(Object.assign({}, d, patch), now);
    patch.emptyRuns = 0;
    status = { status: 'connected', syncing: false, error: null, lastSyncAt: now, nextSyncAt: patch.dueAt, pausedReason: null, errorCode: null, lastSent: sent, live: !!live, loadingHistory: false,
      // never received a single trade: the card says so instead of a bare "Synced"
      noTrades: !(patch.lastActivityAt || d.lastActivityAt) };
    if (access === 'trading' || access === 'investor') status.masterPassword = access === 'trading';
  } else if (result === 'unknown_server') {
    // The worker searched MT5's broker directory and found no such server. That
    // is NOT proof the name is wrong: the directory download itself can fail
    // mid-run, and brand-new prop-firm servers (FundedNext-Server2 and the
    // like) often lag behind in MetaQuotes' public list. So never brick the
    // account on this result: retry quietly first, tell the user from the
    // second consecutive miss, and keep probing a few times a day — the moment
    // the directory answers (or the glitch passes), the account heals itself
    // with no action from the user. "Sync now" stays available throughout.
    patch.unknownServerRuns = (d.unknownServerRuns || 0) + 1;
    patch.loginFails = 0;
    if (d.everSynced || patch.unknownServerRuns < 2) {
      // A server this account has synced from exists — a miss is a directory
      // glitch. Same for a first miss on a fresh link: quick quiet retry.
      patch.dueAt = now + RETRY_EVERY;
      status = { syncing: false, live: false };
    } else {
      patch.dueAt = now + Math.min(patch.unknownServerRuns, 6) * 60 * MIN;
      const near = await suggestServers(d.server).catch(() => []);
      status = { status: 'error', syncing: false, error: UNKNOWN_SERVER_MSG(d.server, near), errorCode: 'unknown_server', suggestions: near, live: false };
    }
  } else if (result === 'wrong_account') {
    // The terminal ran logged in to another MT5 account (the worker refuses
    // to count that run, and the backend refuses its deals). Retry soon.
    patch.workerFails = (d.workerFails || 0) + 1;
    patch.dueAt = now + 3 * MIN;
    console.warn('[hosted]', jobId, 'terminal was on another account:', String(detail || '').slice(0, 120));
    status = { syncing: false, live: false };
  } else if (result === 'not_connected' && detail === 'invalid_account') {
    // The broker answered and said no. A first link is almost always the
    // details, so say so at once; an account that has synced before gets a
    // few retries in case the broker is mid-maintenance.
    patch.loginFails = (d.loginFails || 0) + 1;
    const giveUp = !d.everSynced || patch.loginFails >= MAX_LOGIN_FAILS;
    patch.dueAt = giveUp ? Number.MAX_SAFE_INTEGER : now + RETRY_EVERY * patch.loginFails;
    if (giveUp) {
      patch.loginFails = MAX_LOGIN_FAILS;
      status = { status: 'error', syncing: false, error: BAD_PASSWORD_MSG, errorCode: 'bad_password', live: false };
    } else status = { syncing: false, live: false };
  } else if (result === 'not_connected') {
    // No answer from the broker (down, network, or still connecting). Not the
    // user's details, so never stop: back off, and tell a new link why it waits.
    patch.workerFails = (d.workerFails || 0) + 1;
    patch.dueAt = now + RETRY_EVERY * Math.min(patch.workerFails, 6);
    status = (!d.everSynced && patch.workerFails >= 2)
      ? { status: 'error', syncing: false, error: UNREACHABLE_MSG(d.server), errorCode: 'broker_unreachable', live: false }
      : { syncing: false, live: false };
  } else {
    // send_failed / ea_failed / timeout are on our side, not the user's.
    patch.workerFails = (d.workerFails || 0) + 1;
    patch.dueAt = now + ((!d.everSynced && patch.workerFails >= SLOW_AFTER)
      ? SLOW_EVERY : RETRY_EVERY * Math.min(patch.workerFails, 6));
    console.warn('[hosted]', jobId, result, 'x' + patch.workerFails, String(detail || '').slice(0, 200));
    status = (!d.everSynced && patch.workerFails >= 3)
      ? { status: 'error', syncing: false, error: STUCK_MSG[stuckReason(result, detail)](d.server), errorCode: 'sync_stuck', live: false }
      : { syncing: false, live: false };
  }
  if (result === 'done') {
    if (d.stuckSince) { patch.stuckSince = null; status = Object.assign(status || {}, { stuck: null }); }
  } else if (d.everSynced && (patch.workerFails || 0) >= STUCK_AFTER) {
    // Has synced before, now failing on our side or the broker's: say why.
    patch.stuckSince = d.stuckSince || now;
    status = Object.assign(status || {}, { stuck: stuckStatus(result, detail, d.server, patch.workerFails, patch.stuckSince) });
  }
  await r.update(patch);
  if (fixedServer) status = Object.assign(status || {}, { server: fixedServer });
  if (status) await mt5.setStatus(d.uid, status, d.accountKey);
  console.log(`[hosted] ${workerId} ${jobId.slice(0, 8)}… ${result} +${sent}${failed ? ' failed ' + failed : ''} in ${Math.round((Number(durationMs) || 0) / 1000)}s`);
  return { ok: true, nextDueAt: patch.dueAt };
}

module.exports = { configured, link, unlink, syncNow, isHosted, recheck, healUnknownServer, claim, report, nextDue, noteWeekendTrades, weekendCloseAt, encrypt, decrypt, COL };
