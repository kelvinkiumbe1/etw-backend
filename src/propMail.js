// ── Prop Firm Sync by email ────────────────────────────────────────────────
// Every trader gets a private forwarding address (<token>@<PROPMAIL_DOMAIN>).
// They add one Gmail filter that forwards their prop firms' emails to it; Brevo
// receives the mail (inbound parsing) and posts it here as JSON. Each email is
// read for what it says (new challenge bought, login details, passed, failed,
// payout received) and recorded on users/{uid}/propFirms — the same documents
// the Prop Firm Sync dashboard reads.
//
// Trust: the address token is unguessable (50 random bits) and can be renewed
// from the app. An email is only recorded automatically when it came from a
// known prop firm (or a payment processor they pay through) AND either Gmail
// says it forwarded it for the trader's own address, or the original sender's
// DKIM/DMARC passed. Anything else, and anything that can't be matched to one
// account, waits in the trader's review list instead of being recorded.
//
// Env:  PROPMAIL_DOMAIN   receiving subdomain, e.g. props.etwjournal.space (MX → Brevo)
//       PROPMAIL_SECRET   random string; the Brevo webhook URL ends in /<secret>
//       GROQ_API_KEY      (already set) used to read emails the rules can't
const crypto = require('crypto');

const DOMAIN = () => String(process.env.PROPMAIL_DOMAIN || '').trim().toLowerCase().replace(/^@/, '');
const SECRET = () => String(process.env.PROPMAIL_SECRET || '').trim();
const TOKENS = 'propMailTokens';      // {token} -> { uid, ... }   server-only (catch-all deny)
const LOG = 'propMailLog';            // users/{uid}/propMailLog/{id}
const DAY = 86400000;

// Prop firms: display name (matches the app's firm list), sending domains, and
// names as they appear in email text. Domains also build the Gmail filter.
const FIRMS = [
  { name: 'FTMO', domains: ['ftmo.com'], words: ['ftmo'] },
  { name: 'FundedNext', domains: ['fundednext.com'], words: ['fundednext', 'funded next'] },
  { name: 'Funding Pips', domains: ['fundingpips.com'], words: ['funding pips', 'fundingpips'] },
  { name: 'The5ers', domains: ['the5ers.com'], words: ['the5ers', 'the 5ers', 'the5%ers'] },
  { name: 'Goat Funded Trader', domains: ['goatfundedtrader.com'], words: ['goat funded trader', 'goatfundedtrader', 'goat funded'] },
  { name: 'Maven Trading', domains: ['maventrading.com'], words: ['maven trading', 'maventrading'] },
  { name: 'Apex Trader Funding', domains: ['apextraderfunding.com'], words: ['apex trader funding', 'apextraderfunding'] },
  { name: 'E8 Markets', domains: ['e8markets.com', 'e8funding.com'], words: ['e8 markets', 'e8 funding', 'e8markets'] },
  { name: 'Alpha Capital', domains: ['alphacapitalgroup.uk'], words: ['alpha capital'] },
  { name: 'FXIFY', domains: ['fxify.com'], words: ['fxify'] },
  { name: 'Topstep', domains: ['topstep.com', 'topsteptrader.com'], words: ['topstep'] },
  { name: 'Blue Guardian', domains: ['blueguardian.com'], words: ['blue guardian'] },
  { name: 'Funded Trading Plus', domains: ['fundedtradingplus.com'], words: ['funded trading plus'] },
  { name: 'Instant Funding', domains: ['instantfunding.com', 'instantfunding.io'], words: ['instant funding'] },
  { name: 'Aqua Funded', domains: ['aquafunded.com'], words: ['aqua funded', 'aquafunded'] },
  { name: 'Bright Funded', domains: ['brightfunded.com'], words: ['bright funded', 'brightfunded'] },
  { name: 'Atlas Funded', domains: ['atlasfunded.com'], words: ['atlas funded', 'atlasfunded'] },
  { name: 'Fintokei', domains: ['fintokei.com'], words: ['fintokei'] },
  { name: 'Funded Peaks', domains: ['fundedpeaks.com'], words: ['funded peaks', 'fundedpeaks'] },
  { name: 'Breakout', domains: ['breakoutprop.com'], words: ['breakout prop', 'breakoutprop'] },
];
// Payment processors prop firms pay rewards through. An email from one of these
// only counts when it names a prop firm.
const PAYERS = ['riseworks.io', 'deel.com'];

function firmByDomain(addr) {
  const d = String(addr || '').toLowerCase().split('@').pop();
  return FIRMS.find((f) => f.domains.some((x) => d === x || d.endsWith('.' + x))) || null;
}
function isPayer(addr) {
  const d = String(addr || '').toLowerCase().split('@').pop();
  return PAYERS.some((x) => d === x || d.endsWith('.' + x));
}
function firmByText(text) {
  const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z0-9%]+/g, ' ') + ' ';
  let best = null, at = Infinity;
  for (const f of FIRMS) for (const w of f.words) {
    const i = t.indexOf(' ' + w.replace(/[^a-z0-9%]+/g, ' ') + ' ');
    if (i >= 0 && i < at) { at = i; best = f; }
  }
  return best;
}
function firmByName(name) {
  const n = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!n) return null;
  return FIRMS.find((f) => f.name.toLowerCase().replace(/[^a-z0-9]/g, '') === n || f.words.some((w) => w.replace(/[^a-z0-9]/g, '') === n)) || null;
}
function gmailFilter() {
  return 'from:(' + FIRMS.flatMap((f) => f.domains).concat(PAYERS).join(' OR ') + ')';
}

// ── reading an email ───────────────────────────────────────────────
function htmlToText(h) {
  return String(h || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '  ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&#39;|&rsquo;|&#8217;/gi, '’').replace(/&quot;/gi, '"').replace(/&#36;/g, '$').replace(/&euro;/gi, '€').replace(/&pound;/gi, '£')
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(+n); } catch (e) { return ' '; } })
    .replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}
function bodyOf(it) {
  const txt = String(it.RawTextBody || '').trim();
  const fromHtml = htmlToText(it.RawHtmlBody);
  // Many firms send HTML-only mail with a stub text part; take the fuller one.
  return (fromHtml.length > txt.length * 1.3 ? fromHtml : txt || fromHtml || String(it.ExtractedMarkdownMessage || '')).slice(0, 20000);
}
function htmlLinks(h) { return (String(h || '').match(/href="([^"]+)"/gi) || []).map((x) => x.slice(6, -1).replace(/&amp;/g, '&')).join(' '); }
function headerText(it) {
  const h = it.Headers;
  if (!h) return '';
  if (typeof h === 'string') return h;
  if (Array.isArray(h)) return h.join('\n');
  return Object.keys(h).map((k) => [].concat(h[k]).map((v) => k + ': ' + v).join('\n')).join('\n');
}
function addrOf(m) { return String((m && (m.Address || m.address)) || (typeof m === 'string' ? m : '') || '').trim().toLowerCase(); }

// Original sender of a forwarded email: Gmail auto-forwarding keeps the firm's
// From header. A hand-forwarded email ("Fwd:") has the trader as From and the
// firm's address in the quoted header block.
function originalSender(it, body) {
  const from = addrOf(it.From);
  if (firmByDomain(from) || isPayer(from)) return from;
  const m = /(?:^|\n)\s*(?:from|de|von)\s*:\s*[^\n<]*<?([^\s<>"]+@[^\s<>"]+)>?/i.exec(body);
  return m ? m[1].toLowerCase() : from;
}
function forwarderOf(it, hdr) {
  const xf = /^x-forwarded-for:\s*([^\s]+@[^\s]+)/im.exec(hdr);
  if (xf) return xf[1].toLowerCase();
  const rp = /^return-path:\s*<?([^>\s]+)>?/im.exec(hdr);
  if (rp) { const m = /^([^+@]+)\+caf_=[^@]*@(.+)$/i.exec(rp[1]); if (m) return (m[1] + '@' + m[2]).toLowerCase(); }
  return '';
}
function authPassed(hdr, senderDomain) {
  if (!senderDomain) return false;
  const d = senderDomain.toLowerCase();
  const re = /(dkim=pass[^;\n]*header\.(?:d|i)=@?([a-z0-9.-]+))|(dmarc=pass[^;\n]*header\.from=([a-z0-9.-]+))/gi;
  let m;
  while ((m = re.exec(hdr))) {
    const dom = String(m[2] || m[4] || '').toLowerCase();
    if (dom && (d === dom || d.endsWith('.' + dom) || dom.endsWith('.' + d))) return true;
  }
  return false;
}

// ── PDF invoices attached to the email ──────────────────────────────
// Brevo hands us a DownloadToken per attachment; the file is fetched with our
// API key and its text read with pdf-parse. If pdf-parse isn't installed the
// email is still read from its body, so a missing package never breaks sync.
let _pdf; function pdfLib() {
  if (_pdf === undefined) {
    try {
      const { PDFParse } = require('pdf-parse');   // pdf-parse v2
      _pdf = async (buf) => { const p = new PDFParse({ data: buf }); try { return await p.getText({ first: 4 }); } finally { try { await p.destroy(); } catch (e) {} } };
    } catch (e) { _pdf = null; console.warn('[propmail] pdf-parse not installed — PDF invoices are not read (' + e.message + ')'); }
  }
  return _pdf;
}
const isPdf = (a) => /pdf/i.test(String(a.ContentType || '')) || /\.pdf$/i.test(String(a.Name || ''));
async function pdfTexts(it) {
  const key = process.env.BREVO_API_KEY || '';
  const lib = pdfLib();
  const list = (Array.isArray(it.Attachments) ? it.Attachments : []).filter((a) => a && a.DownloadToken && isPdf(a) && !(+a.ContentLength > 8 * 1024 * 1024)).slice(0, 3);
  if (!key || !lib || !list.length) return '';
  const out = [];
  for (const a of list) {
    try {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 20000);
      const r = await fetch('https://api.brevo.com/v3/inbound/attachments/' + encodeURIComponent(a.DownloadToken), { headers: { 'api-key': key, accept: 'application/pdf' }, signal: ctl.signal });
      clearTimeout(to);
      if (!r.ok) { console.warn('[propmail] attachment download failed', r.status, a.Name || ''); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) continue;
      const d = await lib(buf);
      const txt = String((d && d.text) || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      if (txt) out.push('[Attached PDF: ' + String(a.Name || 'invoice.pdf').slice(0, 80) + ']\n' + txt.slice(0, 12000));
    } catch (e) { console.warn('[propmail] could not read PDF', a.Name || '', e.message); }
  }
  return out.join('\n\n');
}

const CUR = { '$': 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP' };
// Every money amount in the text, with where it sits.
function amountsIn(text) {
  const out = [];
  const re = /(US\$|\$|€|£|\b(?:USD|EUR|GBP)\b)\s?(\d{1,3}(?:[,\s]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s?([kK]\b)?|(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s?(USD|EUR|GBP)\b/g;
  let m;
  while ((m = re.exec(text))) {
    const sym = m[1] || m[5];
    let v = parseFloat(String(m[2] || m[4]).replace(/[,\s]/g, ''));
    if (m[3]) v *= 1000;
    if (!isFinite(v)) continue;
    out.push({ v, cur: CUR[sym] || String(sym).toUpperCase(), i: m.index, raw: m[0] });
  }
  return out;
}
// Account size: "100K", "$100,000 account", "100k Challenge", "Account size: 50,000".
// Account size (the capital): "Account size: $6,000", "Stellar Instant 6K",
// "6K Stellar Instant", "Stellar Instant - $6,000", "Capital: 6,000 USD".
// Falls back to the one size-like figure in the email (a round 1,000+ amount or
// a "6K"), as long as there is exactly one and it isn't the price paid.
const SIZE_WORDS = 'challenge|account|evaluation|eval|funded|instant|stellar|lite|express|2[- ]?step|1[- ]?step|3[- ]?step|swing|normal|aggressive|phase|program|plan|model|hyper growth|high stakes|bootcamp|zero|pro';
function toSize(raw) {
  const s = String(raw).replace(/[,\s]/g, '');
  const v = /k$/i.test(s) ? parseFloat(s) * 1000 : parseFloat(s);
  return v >= 1000 && v <= 2000000 ? v : null;
}
function sizeIn(text, price) {
  const t = String(text);
  const NUM = '(\\d{1,3}(?:[,\\s]\\d{3})+|\\d{4,7}|\\d+(?:\\.\\d+)?\\s?[kK])';
  const tries = [
    new RegExp('(?:account\\s*size|account\\s*balance|initial\\s*(?:balance|capital)|starting\\s*balance|challenge\\s*size|funding\\s*(?:amount|size)|capital|balance|size)\\s*[:\\-–]?\\s*(?:US\\$|\\$|€|£|USD\\s?)?\\s?' + NUM + '\\b', 'i'),
    new RegExp('(?:US\\$|\\$|€|£)?\\s?(\\d{1,3}(?:[,\\s]?\\d{3})*\\s?[kK])\\b\\s*(?:-|–|·)?\\s*\\b(?:' + SIZE_WORDS + ')\\b', 'i'),
    new RegExp('(?:US\\$|\\$|€|£)\\s?(\\d{1,3}(?:,\\d{3})+|\\d{4,7})\\s*(?:usd\\s*)?\\b(?:' + SIZE_WORDS + ')\\b', 'i'),
    new RegExp('\\b(?:' + SIZE_WORDS + ')\\b[^\\n$€£]{0,30}?(?:US\\$|\\$|€|£)\\s?(\\d{1,3}(?:,\\d{3})+|\\d{4,7}|\\d+\\s?[kK])\\b', 'i'),
    new RegExp('\\b(?:' + SIZE_WORDS + ')\\b[^\\n$€£\\d]{0,30}?\\(?\\s*(\\d{1,3}\\s?[kK])\\b', 'i'),
    // FundedNext invoices: "Plan - Stellar Instant 2000 USD $59.99"
    new RegExp('\\b(?:' + SIZE_WORDS + ')\\b[^\\n$€£\\d]{0,30}?\\b(\\d{1,3}(?:,\\d{3})+|\\d{4,7}|\\d+(?:\\.\\d+)?\\s?[kK])\\s*(?:USD|EUR|GBP|USDT)\\b', 'i'),
  ];
  for (const re of tries) {
    const m = re.exec(t);
    const v = m && toSize(m[1]);
    if (v && v !== price) return v;
  }
  // Fallback: exactly one distinct size-like figure.
  const cands = new Set();
  const kre = /(?:^|[^\w.])\$?\s?(\d{1,3}(?:\.\d)?)\s?[kK]\b/g; let m;
  while ((m = kre.exec(t))) { const v = toSize(m[1] + 'k'); if (v) cands.add(v); }
  amountsIn(t).forEach((a) => { if (a.v >= 1000 && a.v % 500 === 0 && a.v !== price) cands.add(a.v); });
  return cands.size === 1 ? [...cands][0] : null;
}
// The product bought, as the firm names it ("Stellar Instant", "Hyper Growth"…).
const PLAN_RE = /\b(stellar\s+(?:1[- ]?step|2[- ]?step|lite|instant)|stellar|hyper\s+growth|high\s+stakes|bootcamp|express(?:\s+(?:consistency|non[- ]consistency))?|instant\s+funding|2[- ]?step\s+pro|1[- ]?step|2[- ]?step|3[- ]?step|swing|aggressive|zero)\b/i;
// "Plan: OMO" / "Account plan: Elite" on an order — the firm's own name for the product.
function labelledPlan(text, firm) {
  const m = /(?:^|[\n>·|]|\s)(?:plan|plan type|program|challenge type)\s*:\s*([A-Za-z0-9][^\n:$€£|]{0,40})/i.exec(String(text));
  if (!m) return null;
  let v = m[1].replace(/\s+(?:platform|account|quantity|qty|price|size|subtotal|total|discount|metatrader|mt[45])\b.*$/i, '').trim();
  if (!v || v.length > 30 || /^\d+$/.test(v) || (firm && v.toLowerCase() === String(firm).toLowerCase())) return null;
  return v;
}
function planIn(text) {
  const m = PLAN_RE.exec(String(text));
  return m ? m[1].replace(/\s+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/(\d) ?- ?Step/i, '$1-Step') : null;
}
function loginIn(text) {
  const m = /(?:mt[45]\s*)?(?:login|account(?:\s*(?:number|no\.?|id|#|login))?|trading\s*account|user\s*id)\s*[:#]?\s*(\d{5,12})\b(?!\s*(?:usd|eur|gbp|k\b|\$))/i.exec(text);
  return m ? m[1] : null;
}
// The phase the email is about: the first one it names.
function phaseIn(text) {
  const t = String(text).toLowerCase();
  const pats = [
    ['Phase 3', /\b(?:phase|step|stage)\s*(?:3|three|iii)\b/],
    ['Phase 2', /\b(?:phase|step|stage)\s*(?:2|two|ii)\b|\bverification\b/],
    ['Funded', /\bfunded (?:account|trader|stage)|\bftmo account\b|\bmaster account\b|\blive account\b/],
    ['Instant funding', /\binstant funding\b|\binstant account\b/],
    ['Phase 1', /\b(?:phase|step|stage)\s*(?:1|one|i)\b|\bchallenge\b|\bevaluation\b/],
  ];
  let best = null, at = Infinity;
  for (const [name, re] of pats) { const m = re.exec(t); if (m && m.index < at) { at = m.index; best = name; } }
  return best;
}
function programIn(text) {
  const t = String(text).toLowerCase();
  if (/\b(1|one)[- ]?step\b/.test(t)) return '1-Step';
  if (/\b(3|three)[- ]?step\b/.test(t)) return '3-Step';
  if (/\b(2|two)[- ]?step\b/.test(t)) return '2-Step';
  if (/\binstant (funding|account)\b/.test(t)) return 'Instant funding';
  if (/\bfutures\b/.test(t)) return 'Futures evaluation';
  return null;
}

const KIND_RE = {
  failed: /\b(breach(?:ed)?|violat(?:ed|ion)|hard (?:rule|limit)|(?:has|have) (?:failed|not passed)|unfortunately[^.\n]{0,80}(?:fail|breach|violat|terminat|did not pass)|account (?:has been |was )?(?:closed|terminated|disabled)|you did not pass|challenge (?:failed|ended)|max(?:imum)? (?:daily )?(?:loss|drawdown) (?:limit )?(?:was |has been )?(?:hit|reached|exceeded))\b/i,
  payout: /\b(payout|pay-?out|withdrawal (?:has been |was )?(?:approved|processed|sent|completed|paid)|profit[- ]split (?:payment|payout|reward|request (?:has been |was )?(?:approved|processed|paid))|reward (?:has been |was )?(?:approved|processed|sent|paid)|you(?:'|’)ve (?:been )?paid|you(?:'|’)?ve received (?:a )?(?:payment|transfer|funds)|you have received (?:a )?(?:payment|transfer|funds)|sent you (?:a )?(?:payment|US\$|\$|€|£)|payment (?:has been |was )?(?:sent|processed) to you|funds (?:have been |were )?sent)\b/i,
  passed: /\b(congratulations?|congrats|you(?:'|’)ve passed|you have passed|passed (?:the |your )?(?:challenge|evaluation|phase|step|verification)|successfully (?:completed|passed)|objectives? (?:met|reached|achieved)|ready for (?:phase|step|stage) ?2|moved? to (?:phase|step|stage) ?2|you(?:'|’)re (?:now )?funded|now (?:a )?funded|funded account (?:is )?(?:ready|approved))\b/i,
  credentials: /\b(login (?:details|credentials)|account credentials|your\b[^.\n]{0,50}\baccount (?:is ready|is live|details|has been (?:created|activated))|server\s*:|password\s*:|investor password)/i,
  purchase: /\b(order (?:confirm\w*|#|number|no\.?|received|complete\w*|summary)|your (?:new )?order|order from|new order|thank you for (?:your )?(?:purchase|order|payment)|receipt|invoice|payment (?:received|successful|confirmed|complete)|amount paid|order total|you(?:'|’)ve purchased|purchase (?:confirm\w*|complete\w*))\b/i,
};
// A brand-new account ("Welcome to your Stellar Instant account", "your challenge
// account is ready") often opens with "Congratulations!" — that is a purchase or
// login details, not a passed evaluation.
const NEW_ACCOUNT_RE = /\b(welcome to (?:your|the)\b[^.\n]{0,60}\baccount|your\b[^.\n]{0,50}\baccount (?:is ready|is live|has been (?:created|activated))|new (?:challenge|evaluation|instant|funded)?\s*account|account (?:details|credentials)|login (?:details|credentials))/i;
const PASS_RE = /\b(you(?:'|’)ve passed|you have passed|passed (?:the |your )?(?:challenge|evaluation|phase|step|stage|verification)|successfully (?:completed|passed) (?:the |your )?(?:challenge|evaluation|phase|step|stage)|objectives? (?:met|reached|achieved)|(?:ready for|moved? to|advanced? to|progress(?:ed)? to) (?:phase|step|stage) ?(?:2|3|two|three)|you(?:'|’)re (?:now )?funded|now (?:a )?funded trader)\b/i;
const RECEIPT_RE = /\b(invoice|receipt|order (?:total|summary|number|#)|total paid|amount paid|grand total|subtotal|payment (?:received|successful|method))\b/i;
// The amount on the "total" line: the first amount right after the label.
// "Total paid / Amount paid / Grand total / Order total" beat a plain "Total",
// and the last plain "Total" wins (it comes after subtotals and discounts).
function totalIn(text, amounts, size) {
  const re = /\b(order total|total paid|amount paid|total charged|grand total|total(?! (?:profit|balance|drawdown|loss)))\b/gi;
  let strong = null, plain = null, m;
  while ((m = re.exec(text))) {
    const end = m.index + m[0].length;
    const a = amounts.filter((x) => x.i >= end && x.i <= end + 40 && x.v !== size && x.v >= 0).sort((x, y) => x.i - y.i)[0];
    if (!a) continue;
    if (/paid|grand|order|charged/i.test(m[1])) { if (!strong) strong = a; } else plain = a;
  }
  return strong || plain;
}
function ruleRead(subject, body, pdfText) {
  const s = String(subject || ''), b = String(body || ''), pdf = String(pdfText || '');
  const all = s + '\n' + b + (pdf ? '\n' + pdf : '');
  let kind = 'other';
  // Subject first: it says what the email is about; the body has footers that mention everything.
  for (const k of ['failed', 'payout', 'passed', 'purchase', 'credentials']) if (KIND_RE[k].test(s)) { kind = k; break; }
  if (kind === 'other') for (const k of ['failed', 'payout', 'passed', 'purchase', 'credentials']) if (KIND_RE[k].test(b.slice(0, 3000))) { kind = k; break; }
  // An order summary (subtotal, discount, total) is a purchase, whatever add-ons it lists.
  const orderLike = /\b(order summary|order #|order number|subtotal)\b/i.test(b.slice(0, 6000)) && /\btotal\b/i.test(b.slice(0, 6000));
  // "Congratulations on your purchase!" is a purchase, not a pass.
  if (kind === 'passed' && !PASS_RE.test(s + '\n' + b.slice(0, 3000)) && (orderLike || KIND_RE.purchase.test(s) || RECEIPT_RE.test(b.slice(0, 4000)))) kind = 'purchase';
  if (orderLike && !KIND_RE.payout.test(s) && !KIND_RE.failed.test(s) && !PASS_RE.test(s) && ['payout', 'passed', 'other', 'credentials'].includes(kind)) kind = 'purchase';
  const instant = /\binstant\b/i.test(s + '\n' + b.slice(0, 1500));
  // "Congratulations" alone is not a pass: a new account, or any instant account (it has no evaluation to pass), is not one.
  if (kind === 'passed' && !PASS_RE.test(s + '\n' + b.slice(0, 3000)) && (NEW_ACCOUNT_RE.test(s + '\n' + b.slice(0, 3000)) || instant)) kind = 'credentials';
  if (kind === 'passed' && instant && NEW_ACCOUNT_RE.test(s)) kind = 'credentials';
  if (kind === 'other' && NEW_ACCOUNT_RE.test(s + '\n' + b.slice(0, 3000))) kind = 'credentials';
  // A receipt attached to a new-account email: it is the purchase, with the price on the PDF.
  if ((kind === 'credentials' || kind === 'other') && pdf && RECEIPT_RE.test(pdf) && amountsIn(pdf).length) kind = 'purchase';
  const amounts = amountsIn(all);
  const size = sizeIn(all);
  let amount = null, currency = (amounts[0] && amounts[0].cur) || 'USD';
  const near = (re) => {
    const m = re.exec(all); if (!m) return null;
    return amounts.filter((a) => a.i >= m.index - 10 && a.i <= m.index + 160 && a.v !== size).sort((x, y) => x.i - y.i)[0] || null;
  };
  if (kind === 'purchase') {
    // The receipt PDF is the most reliable place for the price paid.
    const totalRe = /\b(order total|total paid|amount paid|total charged|grand total|total(?! (?:profit|balance)))\b/i;
    let a = null;
    if (pdf && RECEIPT_RE.test(pdf)) {
      const pa = amountsIn(pdf);
      a = totalIn(pdf, pa, size) || pa.filter((x) => x.v !== size && x.v > 0 && x.v < 5000).sort((x, y) => y.v - x.v)[0] || null;
    }
    a = a || totalIn(all, amounts, size) || amounts.filter((x) => x.v !== size && x.v > 0 && x.v < 5000).sort((x, y) => y.v - x.v)[0];
    if (a) { amount = a.v; currency = a.cur; }
  } else if (kind === 'payout') {
    const a = near(/\b(payout|amount|reward|profit split|you(?:'|’)ve been paid|you have received|transfer(?:red)?|sent)\b/i)
      || amounts.filter((x) => x.v !== size && x.v > 0).sort((x, y) => y.v - x.v)[0];
    if (a) { amount = a.v; currency = a.cur; }
  }
  let sz = size;
  if (sz && amount && sz === amount) sz = sizeIn(all, amount);
  const plan = planIn(s + '\n' + pdf + '\n' + b) || labelledPlan(pdf + '\n' + b);
  const program = programIn(all) || (plan && /instant/i.test(plan) ? 'Instant funding' : plan && /1-step/i.test(plan) ? '1-Step' : plan && /3-step/i.test(plan) ? '3-Step' : plan && /2-step|lite/i.test(plan) ? '2-Step' : null);
  return { kind, amount, currency, size: sz, plan, login: loginIn(all), phase: phaseIn(all), program, reset: /\breset\b/i.test(s + '\n' + b.slice(0, 2000) + '\n' + pdf.slice(0, 2000)) };
}

// ETW AI reads what the rules couldn't settle. Its numbers only count when they
// actually appear in the email, so a guess can never become a record.
async function aiRead({ from, subject, body, date }) {
  const key = process.env.GROQ_API_KEY || '';
  if (!key) return null;
  const sys = 'You read emails that prop trading firms send to traders (challenge purchases, account login details, pass or fail notices, payouts). Reply with one JSON object and nothing else.';
  const user = 'From: ' + from + '\nDate: ' + date + '\nSubject: ' + subject + '\n\n' + String(body).slice(0, 7000) +
    '\n\nReturn JSON: {"kind":"purchase|credentials|passed|failed|payout|other","firm":string|null,"amount":number|null,"currency":"USD|EUR|GBP|other"|null,"accountSize":number|null,"login":string|null,"phase":"Phase 1|Phase 2|Phase 3|Funded|Instant funding"|null,"program":"1-Step|2-Step|3-Step|Instant funding|Futures evaluation"|null,"confidence":0-1}. ' +
    'purchase = the trader bought a challenge, evaluation, reset or account (amount = total paid). credentials = login details for an account. passed = an evaluation phase was passed or the trader got funded. failed = an account was breached or failed. payout = the firm paid the trader (amount = what the trader receives). other = anything else (marketing, newsletters, reminders, discount codes). accountSize = the trading account size, e.g. 100000 for a 100K account. Use null for anything the email does not state.';
  for (const model of ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']) {
    try {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 20000);
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({ model, temperature: 0, max_tokens: 600, reasoning_effort: 'low', response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] }),
      });
      clearTimeout(to);
      if (r.status === 429) continue;
      if (!r.ok) return null;
      const j = await r.json();
      return JSON.parse((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || 'null');
    } catch (e) { /* next model */ }
  }
  return null;
}
function appearsIn(text, v) {
  if (!(v > 0)) return false;
  const t = String(text).replace(/,/g, '');
  const forms = [String(v), v.toFixed(2), String(Math.round(v))];
  if (v >= 1000 && v % 1000 === 0) forms.push((v / 1000) + 'k', (v / 1000) + 'K');
  return forms.some((f) => new RegExp('(^|[^\\d.])' + f.replace('.', '\\.') + '(?![\\d])', 'i').test(t));
}

async function readEmail({ from, subject, body, date, pdf }) {
  const rule = ruleRead(subject, body, pdf);
  if (pdf) body = body + '\n\n' + pdf;
  const firmGuess = firmByDomain(from) || firmByText(subject + '\n' + body);
  let out = Object.assign({ firm: firmGuess ? firmGuess.name : null, confidence: 0.6, by: 'rules' }, rule);
  const settled = (o) => o.kind !== 'other' && o.firm && (
    o.kind === 'purchase' ? o.amount > 0 && o.size :
    o.kind === 'payout' ? o.amount > 0 :
    o.kind === 'credentials' ? o.size || o.login : true);
  if (settled(out)) out.confidence = 0.85;
  else {
    const ai = await aiRead({ from, subject, body, date });
    if (ai && typeof ai === 'object') {
      const all = subject + '\n' + body;
      const kind = ['purchase', 'credentials', 'passed', 'failed', 'payout', 'other'].includes(ai.kind) ? ai.kind : out.kind;
      const aiFirm = firmByName(ai.firm) || (ai.firm ? firmByText(ai.firm) : null);
      out = {
        kind,
        firm: out.firm || (aiFirm && aiFirm.name) || (ai.firm ? String(ai.firm).slice(0, 60) : null),
        amount: out.amount || (appearsIn(all, +ai.amount) ? +ai.amount : null),
        currency: out.currency || (/^(USD|EUR|GBP)$/.test(ai.currency) ? ai.currency : 'USD'),
        size: out.size || (appearsIn(all, +ai.accountSize) && +ai.accountSize >= 1000 ? +ai.accountSize : null),
        plan: out.plan || null,
        login: out.login || (ai.login && new RegExp('\\b' + String(ai.login).replace(/\D/g, '') + '\\b').test(all) ? String(ai.login).replace(/\D/g, '') : null),
        phase: out.phase || ai.phase || null,
        program: out.program || ai.program || null,
        confidence: Math.max(0, Math.min(1, +ai.confidence || 0)),
        by: 'ai',
      };
    }
  }
  return out;
}

// ── recording ──────────────────────────────────────────────────────
const TEMPLATES = {
  '2-Step': { program: '2-Step', target: 10, maxDD: 10, ddType: 'static', daily: 5, minDays: 4 },
  '1-Step': { program: '1-Step', target: 10, maxDD: 6, ddType: 'trailing', daily: 3, minDays: 3 },
  '3-Step': { program: '3-Step', target: 6, maxDD: 6, ddType: 'static', daily: 4, minDays: 3 },
  'Instant funding': { program: 'Instant funding', target: 0, maxDD: 6, ddType: 'trailing', daily: 3, minDays: 0 },
  'Futures evaluation': { program: 'Futures evaluation', target: 6, maxDD: 4, ddType: 'eod', daily: 0, minDays: 2 },
};
const isEval = (a) => /^Phase/.test(a.phase || 'Phase 1');
const statusOf = (a) => a.status || (a.manualStatus && a.manualStatus !== 'auto' ? a.manualStatus : (isEval(a) ? 'active' : 'funded'));
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const sameFirm = (a, firm) => { const x = firmByName(a.firm), y = firmByName(firm); return x && y ? x === y : String(a.firm || '').toLowerCase().replace(/[^a-z0-9]/g, '') === String(firm || '').toLowerCase().replace(/[^a-z0-9]/g, ''); };
function rid() { return 'pf' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); }

// The one account an email is about, or null when it can't be told apart.
function pickAccount(list, r, want) {
  let c = list.filter((a) => sameFirm(a, r.firm) && statusOf(a) !== 'archived');
  if (want) c = c.filter(want);
  if (r.login) {
    const byLogin = c.filter((a) => String(a.brokerLogin || '').replace(/\D/g, '') === r.login);
    if (byLogin.length === 1) return byLogin[0];
    if (byLogin.length > 1) return null;
    c = c.filter((a) => !a.brokerLogin);                     // a login we don't know: only accounts without one
  }
  if (r.size) c = c.filter((a) => Math.abs((+a.size || 0) - r.size) < 1);
  return c.length === 1 ? c[0] : null;
}

function newAccount(uid, r, when, extra) {
  const program = r.program || (r.phase === 'Instant funding' ? 'Instant funding' : '2-Step');
  return Object.assign({
    firm: r.firm, size: r.size || 0, currency: r.currency || 'USD', cost: r.kind === 'purchase' ? (r.amount || 0) : 0,
    phase: r.phase || (program === 'Instant funding' ? 'Instant funding' : 'Phase 1'),
    purchaseDate: ymd(when), startDate: ymd(when), brokerLogin: r.login || '', plan: r.plan || '',
    accountId: '', payouts: [], resets: [], extras: [], source: 'email', uid,
    createdAt: Date.now(), updatedAt: Date.now(),
  }, TEMPLATES[program] || TEMPLATES['2-Step'], extra || {}, { status: /^Phase/.test((extra && extra.phase) || r.phase || 'Phase 1') ? 'active' : 'funded' });
}

// Apply one read email to the trader's accounts. Returns { status, propId?, note }.
async function record(db, uid, r, when, ref) {
  const col = db.collection('users').doc(uid).collection('propFirms');
  const snap = await col.get();
  const list = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const put = (id, data) => col.doc(id).set(Object.assign({}, data, { updatedAt: Date.now() }), { merge: true });
  const day = ymd(when);

  if (r.kind === 'purchase') {
    if (!(r.amount > 0) || (!r.size && !(r.login && list.some((a) => String(a.brokerLogin || '').replace(/\D/g, '') === r.login)))) return { status: 'review', note: 'Couldn’t read the ' + (r.amount > 0 ? 'account size' : 'price') + ' from this email.' };
    // A reset of an account we already track (same login), or the same order seen twice.
    if (r.login) {
      const same = pickAccount(list, r);
      // The same account again: fill in what we didn't know (price, size, plan)
      // — otherwise it's just the same email forwarded twice.
      if (same && same.brokerLogin && !r.reset) {
        const fix = {};
        if (!(+same.cost > 0) && r.amount > 0) fix.cost = r.amount;
        if (!(+same.size > 0) && r.size) fix.size = r.size;
        if (!same.plan && r.plan) fix.plan = r.plan;
        if (r.phase === 'Instant funding' && same.phase !== 'Instant funding') Object.assign(fix, { phase: 'Instant funding', program: 'Instant funding' });
        if (r.phase === 'Instant funding' && statusOf(same) === 'active') fix.status = 'funded';   // an instant account is funded from day one
        if (same.parentId && r.phase === 'Instant funding') fix.parentId = admin_delete();
        if (!Object.keys(fix).length) return { status: 'duplicate', propId: same.id };
        await put(same.id, fix);
        return { status: 'recorded', propId: same.id, note: 'Updated' };
      }
      if (same && same.brokerLogin) {
        const resets = (same.resets || []).concat([{ date: day, amount: r.amount, ref }]);
        if ((same.resets || []).some((x) => x.ref === ref)) return { status: 'duplicate', propId: same.id };
        await put(same.id, { resets, status: 'active' });
        return { status: 'recorded', propId: same.id, note: 'Reset' };
      }
    }
    const dup = list.find((a) => sameFirm(a, r.firm) && Math.abs((+a.size || 0) - r.size) < 1 && a.purchaseDate === day && Math.abs((+a.cost || 0) - r.amount) < 0.01);
    if (dup) return { status: 'duplicate', propId: dup.id };
    const id = rid();
    await col.doc(id).set(newAccount(uid, r, when, { emailRef: ref }));
    return { status: 'recorded', propId: id };
  }

  // An Instant account's welcome email that carries its price is the purchase itself.
  const instant = r.phase === 'Instant funding' || r.program === 'Instant funding';
  if (r.kind === 'credentials' && instant && r.amount > 0 && (r.size || (r.login && list.some((a) => String(a.brokerLogin || '').replace(/\D/g, '') === r.login)))) return record(db, uid, Object.assign({}, r, { kind: 'purchase' }), when, ref);

  if (r.kind === 'credentials') {
    if (!r.size && !r.login) return { status: 'ignored', note: 'No account details in this email.' };
    // Login details for an account bought in the last month that has no login yet.
    const fresh = list.filter((a) => sameFirm(a, r.firm) && !a.brokerLogin && (!r.size || Math.abs((+a.size || 0) - r.size) < 1)
      && (Date.parse(a.purchaseDate || '') || a.createdAt || 0) > when - 31 * DAY && statusOf(a) === 'active'
      && (!r.phase || (a.phase || 'Phase 1') === r.phase));
    if (fresh.length === 1) { await put(fresh[0].id, { brokerLogin: r.login || '', size: fresh[0].size || r.size || 0, plan: fresh[0].plan || r.plan || '' }); return { status: 'recorded', propId: fresh[0].id, note: 'Login details' }; }
    if (r.login && list.some((a) => String(a.brokerLogin || '').replace(/\D/g, '') === r.login)) return { status: 'duplicate' };
    // The next phase of an account that passed: a new account at no cost.
    const passed = list.filter((a) => sameFirm(a, r.firm) && statusOf(a) === 'passed' && (!r.size || Math.abs((+a.size || 0) - r.size) < 1) && !list.some((b) => b.parentId === a.id));
    if (passed.length === 1 && (r.phase || '') !== 'Phase 1' && !instant) {
      const p = passed[0], next = r.phase || (p.phase === 'Phase 1' && p.program !== '1-Step' ? 'Phase 2' : 'Funded');
      const id = rid();
      await col.doc(id).set(newAccount(uid, Object.assign({}, r, { kind: 'credentials', size: p.size, phase: next, program: p.program }), when,
        { parentId: p.id, cost: 0, currency: p.currency || 'USD', emailRef: ref }));
      return { status: 'recorded', propId: id, note: next };
    }
    if (!r.size) return { status: 'review', note: 'Login details for an account we couldn’t match.' };
    return { status: 'review', note: 'New account without a price in the email.' };
  }

  if (r.kind === 'passed' || r.kind === 'failed') {
    const a = pickAccount(list, r, r.kind === 'passed' ? (x) => isEval(x) && statusOf(x) === 'active' : (x) => ['active', 'funded'].includes(statusOf(x)));
    if (!a) return { status: 'review', note: 'Couldn’t tell which ' + (r.firm || '') + ' account this is about.' };
    if (statusOf(a) === r.kind) return { status: 'duplicate', propId: a.id };
    await put(a.id, { status: r.kind, statusAt: when, endDate: day, manualStatus: r.kind, statusRef: ref });
    return { status: 'recorded', propId: a.id };
  }

  if (r.kind === 'payout') {
    if (!(r.amount > 0)) return { status: 'review', note: 'Couldn’t read the payout amount.' };
    const a = pickAccount(list, r, (x) => !isEval(x) || statusOf(x) === 'funded');
    if (!a) return { status: 'review', note: 'Couldn’t tell which funded account this payout is for.' };
    if ((a.payouts || []).some((p) => p.ref === ref || (p.date === day && Math.abs((+p.amount || 0) - r.amount) < 0.01))) return { status: 'duplicate', propId: a.id };
    await put(a.id, { payouts: (a.payouts || []).concat([{ date: day, amount: r.amount, gross: 0, ref, via: 'email' }]) });
    return { status: 'recorded', propId: a.id };
  }
  return { status: 'ignored' };
}

let _fieldDelete = () => null;
function admin_delete() { return _fieldDelete(); }

// ── mount ──────────────────────────────────────────────────────────
function mount(app, { db, admin, requireAuth, access, limiter, express }) {
  _fieldDelete = () => admin.firestore.FieldValue.delete();
  const tokRef = (t) => db.collection(TOKENS).doc(t);
  const logCol = (uid) => db.collection('users').doc(uid).collection(LOG);
  const userRef = (uid) => db.collection('users').doc(uid);
  const newToken = () => { const A = 'abcdefghjkmnpqrstuvwxyz23456789'; let s = ''; for (let i = 0; i < 10; i++) s += A[crypto.randomInt(A.length)]; return s; };
  const same = (a, b) => { const h = (v) => crypto.createHash('sha256').update(String(v)).digest(); return !!a && !!b && crypto.timingSafeEqual(h(a), h(b)); };

  async function tokenFor(uid, rotate) {
    const u = await userRef(uid).get();
    const cur = u.exists && u.data().propMail && u.data().propMail.token;
    if (cur && !rotate) {
      const t = await tokRef(cur).get();
      if (t.exists && t.data().uid === uid) return { token: cur, info: t.data() };
    }
    let token;
    for (let i = 0; i < 5; i++) {
      const cand = newToken();
      const ok = await db.runTransaction(async (tx) => { const s = await tx.get(tokRef(cand)); if (s.exists) return false; tx.set(tokRef(cand), { uid, createdAt: Date.now(), count: 0 }); return true; });
      if (ok) { token = cand; break; }
    }
    if (!token) throw new Error('Could not create an address.');
    if (cur && rotate) await tokRef(cur).delete().catch(() => {});
    await userRef(uid).set({ propMail: { token, createdAt: Date.now() } }, { merge: true });
    return { token, info: { uid, createdAt: Date.now(), count: 0 } };
  }

  function publicState(token, info, review, recent) {
    const d = DOMAIN();
    return {
      ok: true, configured: !!(d && SECRET()), address: d ? token + '@' + d : null, filter: gmailFilter(),
      gmail: (info.gmailCode || info.gmailLink) && Date.now() - (info.gmailCodeAt || 0) < 3 * DAY ? { code: info.gmailCode || null, at: info.gmailCodeAt, from: info.gmailFrom || null, link: info.gmailLink || null } : null,
      forwarders: info.forwarders || [], lastAt: info.lastAt || null, count: info.count || 0, recorded: info.recorded || 0,
      review, recent,
    };
  }

  app.get('/api/propmail/me', limiter, requireAuth, async (req, res) => {
    try {
      const { token, info } = await tokenFor(req.uid, false);
      const s = await logCol(req.uid).orderBy('at', 'desc').limit(60).get();
      const rows = s.docs.map((d) => Object.assign({ id: d.id }, d.data()));
      // The trader's prop accounts as the server sees them, so the dashboard
      // still shows them if the browser's own Firestore read fails.
      const acc = await userRef(req.uid).collection('propFirms').limit(300).get().catch(() => null);
      res.set('Cache-Control', 'no-store');
      res.json(Object.assign(publicState(token, info, rows.filter((x) => x.status === 'review'), rows.filter((x) => x.status !== 'review').slice(0, 20)),
        { accounts: acc ? acc.docs.map((d) => Object.assign({ id: d.id }, d.data())) : null }));
    } catch (e) { console.error('propmail/me:', e.message); res.status(500).json({ error: 'Could not load email sync.' }); }
  });

  app.post('/api/propmail/rotate', limiter, requireAuth, async (req, res) => {
    try { const { token, info } = await tokenFor(req.uid, true); res.json(publicState(token, info, [], [])); }
    catch (e) { console.error('propmail/rotate:', e.message); res.status(500).json({ error: 'Could not create a new address.' }); }
  });

  // Remove emails from the "Last emails received" list. Only the list entry
  // goes — accounts it recorded stay (delete those from the account itself).
  app.post('/api/propmail/log/delete', limiter, requireAuth, async (req, res) => {
    const b = req.body || {};
    try {
      if (b.all === true) {
        const s = await logCol(req.uid).orderBy('at', 'desc').limit(300).get();
        const batch = db.batch(); let n = 0;
        s.docs.forEach((d) => { if (d.data().status !== 'review') { batch.delete(d.ref); n++; } });
        if (n) await batch.commit();
        return res.json({ ok: true, removed: n });
      }
      const id = String(b.id || '');
      if (!/^[a-f0-9]{24,64}$/.test(id)) return res.status(400).json({ error: 'Unknown email.' });
      await logCol(req.uid).doc(id).delete();
      res.json({ ok: true, removed: 1 });
    } catch (e) { console.error('propmail/log/delete:', e.message); res.status(500).json({ error: 'Could not remove that. Please try again.' }); }
  });

  // Settle an email from the review list: record it on a chosen account, add it
  // as a new account, or dismiss it.
  app.post('/api/propmail/resolve', limiter, requireAuth, async (req, res) => {
    const b = req.body || {};
    const id = String(b.id || '');
    if (!/^[a-f0-9]{24,64}$/.test(id)) return res.status(400).json({ error: 'Unknown email.' });
    try {
      const ref = logCol(req.uid).doc(id);
      const s = await ref.get();
      if (!s.exists) return res.status(404).json({ error: 'That email is no longer in your list.' });
      const x = s.data();
      if (b.action === 'dismiss') { await ref.set({ status: 'dismissed', resolvedAt: Date.now() }, { merge: true }); return res.json({ ok: true }); }
      const r = Object.assign({}, x.read || {});
      ['amount', 'size'].forEach((k) => { if (b[k] != null && isFinite(+b[k]) && +b[k] >= 0) r[k] = +b[k]; });
      if (b.firm) r.firm = String(b.firm).slice(0, 60);
      if (b.kind && ['purchase', 'credentials', 'passed', 'failed', 'payout'].includes(b.kind)) r.kind = b.kind;
      const col = userRef(req.uid).collection('propFirms');
      const when = Number(x.when) || Date.now(), day = ymd(when);
      let propId = String(b.propId || '');
      if (b.action === 'new') {
        if (!r.firm) return res.status(400).json({ error: 'Choose the prop firm.' });
        propId = rid();
        const extra = { emailRef: id, cost: r.kind === 'purchase' ? (r.amount || 0) : 0 };
        if (r.kind === 'payout') Object.assign(extra, { phase: 'Funded', payouts: r.amount > 0 ? [{ date: day, amount: r.amount, gross: 0, ref: id, via: 'email' }] : [] });
        const acct = newAccount(req.uid, Object.assign({}, r, { kind: 'purchase', amount: extra.cost }), when, extra);
        if (r.kind === 'passed' || r.kind === 'failed') Object.assign(acct, { status: r.kind, manualStatus: r.kind, statusAt: when, endDate: day });
        await col.doc(propId).set(acct);
      } else if (b.action === 'apply') {
        if (!/^[\w-]{4,64}$/.test(propId)) return res.status(400).json({ error: 'Choose an account.' });
        const a = await col.doc(propId).get();
        if (!a.exists) return res.status(404).json({ error: 'That account no longer exists.' });
        const ad = a.data();
        if (r.kind === 'payout') {
          if (!(r.amount > 0)) return res.status(400).json({ error: 'Enter the payout amount.' });
          await col.doc(propId).set({ payouts: (ad.payouts || []).concat([{ date: day, amount: r.amount, gross: 0, ref: id, via: 'email' }]), updatedAt: Date.now() }, { merge: true });
        } else if (r.kind === 'passed' || r.kind === 'failed') {
          await col.doc(propId).set({ status: r.kind, manualStatus: r.kind, statusAt: when, endDate: day, statusRef: id, updatedAt: Date.now() }, { merge: true });
        } else if (r.kind === 'credentials') {
          await col.doc(propId).set({ brokerLogin: r.login || ad.brokerLogin || '', size: ad.size || r.size || 0, updatedAt: Date.now() }, { merge: true });
        } else if (r.kind === 'purchase') {
          await col.doc(propId).set({ resets: (ad.resets || []).concat([{ date: day, amount: r.amount || 0, ref: id }]), status: 'active', updatedAt: Date.now() }, { merge: true });
        } else return res.status(400).json({ error: 'Choose what this email is.' });
      } else return res.status(400).json({ error: 'Unknown action.' });
      await ref.set({ status: 'recorded', propId, resolvedAt: Date.now(), read: r }, { merge: true });
      res.json({ ok: true, propId });
    } catch (e) { console.error('propmail/resolve:', e.message); res.status(500).json({ error: 'Could not save that. Please try again.' }); }
  });

  // Brevo inbound webhook. Answers at once; the emails are read after.
  app.post('/api/propmail/inbound/:key', express.json({ limit: '15mb' }), async (req, res) => {
    if (!SECRET() || !same(req.params.key, SECRET())) return res.status(403).json({ error: 'forbidden' });
    res.json({ ok: true });
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    for (const it of items.slice(0, 50)) {
      try { await handle(it); } catch (e) { console.error('[propmail] item failed:', e.message); }
    }
  });

  async function handle(it) {
    const d = DOMAIN();
    const rcpts = [].concat(it.Recipients || [], it.To || [], it.Cc || []).map(addrOf).filter((a) => a.endsWith('@' + d));
    const tokens = [...new Set(rcpts.map((a) => a.split('@')[0].split('+')[0]).filter((t) => /^[a-z0-9]{10}$/.test(t)))];
    if (!tokens.length) return;
    const hdr = headerText(it);
    const body = bodyOf(it);
    const subject = String(it.Subject || '').slice(0, 300);
    const when = Date.parse(it.SentAtDate || '') || Date.now();
    const msgId = String(it.MessageId || (subject + '|' + it.SentAtDate + '|' + addrOf(it.From)));
    for (const token of tokens) {
      const tRef = tokRef(token);
      const t = await tRef.get();
      if (!t.exists) continue;
      const info = t.data(), uid = info.uid;
      const from = addrOf(it.From);

      // Gmail's "confirm forwarding" email: show the code in the app.
      if (/forwarding-noreply@google\.com$/.test(from) || /gmail forwarding confirmation/i.test(subject)) {
        // Gmail puts the code in the subject — "(#123456789) Gmail Forwarding Confirmation…" —
        // and older emails also had "Confirmation code: …" in the body.
        const code = (/\(#\s*(\d{6,12})\)/.exec(subject) || [])[1] || (/confirmation code\s*:?\s*(\d{6,12})/i.exec(body) || [])[1]
          || (/\b(\d{9})\b/.exec(subject + ' ' + body) || [])[1] || null;
        const who = ((/([^\s<>()]+@[^\s<>()]+)\s+has requested to automatically forward/i.exec(body) || [])[1] || '').toLowerCase();
        const link = (/(https:\/\/mail(?:-settings)?\.google\.com\/[^\s<>")]+)/i.exec(body + ' ' + htmlLinks(it.RawHtmlBody)) || [])[1] || null;
        await tRef.set({ gmailCode: code, gmailCodeAt: Date.now(), gmailFrom: who || null, gmailLink: link,
          forwarders: who ? admin.firestore.FieldValue.arrayUnion(who) : (info.forwarders || []) }, { merge: true });
        console.log('[propmail] gmail confirmation for', uid);
        continue;
      }

      // Volume cap: 300 emails a day per trader.
      const today = ymd(Date.now());
      if (info.day === today && (info.dayCount || 0) >= 300) continue;
      await tRef.set({ day: today, dayCount: info.day === today ? admin.firestore.FieldValue.increment(1) : 1, lastAt: Date.now(), count: admin.firestore.FieldValue.increment(1) }, { merge: true });

      const id = crypto.createHash('sha256').update(uid + '|' + msgId).digest('hex').slice(0, 32);
      const lref = logCol(uid).doc(id);
      if ((await lref.get()).exists) continue;                              // same email twice

      const orig = originalSender(it, body);
      const firmDom = firmByDomain(orig), payer = isPayer(orig);
      const fwd = forwarderOf(it, hdr);
      let userEmail = '';
      try { userEmail = String((await admin.auth().getUser(uid)).email || '').toLowerCase(); } catch (e) {}
      const allowed = new Set([userEmail].concat(info.forwarders || []).filter(Boolean));
      const trusted = (fwd && allowed.has(fwd)) || authPassed(hdr, orig.split('@').pop()) || (!fwd && allowed.has(from));

      const base = { at: Date.now(), when, from: orig, subject, trusted, forwardedBy: fwd || null };
      // The invoice is often a PDF attachment, with little in the email body itself.
      const pdf = await pdfTexts(it);
      if (!firmDom && !payer && !firmByText(subject + '\n' + body.slice(0, 2000) + '\n' + pdf.slice(0, 3000))) {
        await lref.set(Object.assign(base, { status: 'ignored', note: 'Not from a prop firm we know.' }));
        console.log('[propmail]', uid, 'ignored (unknown sender)', orig, '|', subject.slice(0, 80));
        continue;
      }
      const r = await readEmail({ from: orig, subject, body, pdf, date: new Date(when).toUTCString() });
      if (pdf) r.fromPdf = true;
      if (payer && !r.firm) r.kind = 'other';
      const read = { pdf: !!r.fromPdf, reset: !!r.reset, plan: r.plan || null, kind: r.kind, firm: r.firm || null, amount: r.amount || null, currency: r.currency || 'USD', size: r.size || null, login: r.login || null, phase: r.phase || null, program: r.program || null, by: r.by, confidence: r.confidence };
      if (r.kind === 'other') { await lref.set(Object.assign(base, { status: 'ignored', read, note: 'Nothing to record (newsletter, offer or reminder).' })); console.log('[propmail]', uid, 'ignored (other)', orig, '|', subject.slice(0, 80)); continue; }

      let a;
      try { a = await access.accessFor(uid, null); } catch (e) { a = { active: true }; }
      if (!a || !a.active) { await lref.set(Object.assign(base, { status: 'review', read, note: 'Your plan isn’t active, so this wasn’t recorded.' })); continue; }

      if (!trusted || (r.confidence || 0) < 0.7 || (!firmDom && !payer && r.by === 'ai')) {
        await lref.set(Object.assign(base, { status: 'review', read, note: !trusted ? 'Forwarded from an address we don’t recognise.' : 'Check the details before recording.' }));
        console.log('[propmail]', uid, 'review', read.kind, read.firm, trusted ? 'low confidence' : 'untrusted forwarder ' + (fwd || from));
        continue;
      }
      const out = await record(db, uid, read, when, id);
      await lref.set(Object.assign(base, { status: out.status === 'duplicate' ? 'recorded' : out.status, read, propId: out.propId || null, note: out.status === 'duplicate' ? 'Already recorded.' : (out.note || null) }));
      if (out.status === 'recorded') await tRef.set({ recorded: admin.firestore.FieldValue.increment(1) }, { merge: true });
      console.log('[propmail]', uid, read.kind, read.firm, '->', out.status);
    }
  }
}

module.exports = { mount, readEmail, ruleRead, record, pickAccount, gmailFilter, FIRMS, firmByDomain, firmByText, sizeIn, amountsIn, originalSender, forwarderOf, authPassed, bodyOf, htmlToText };
