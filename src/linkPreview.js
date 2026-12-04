// Link previews for the channels ETW mentors share in ETW University.
// Only YouTube channels and Telegram channels/groups. The server fetches ONLY those
// exact hosts over https (redirects are followed only to the same allow-list), reads
// a capped amount of the page and returns the public card data: name, picture,
// description, follower count, and for YouTube the latest uploads. Nothing private is
// read and nothing is stored apart from a short in-memory cache.

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const TG_HOSTS = new Set(['t.me', 'www.t.me', 'telegram.me', 'www.telegram.me']);
const FETCH_HOSTS = new Set([...YT_HOSTS, ...TG_HOSTS]);
const IMG_HOST = /^(?:yt3\.googleusercontent\.com|yt3\.ggpht\.com|i\.ytimg\.com|[a-z0-9-]+\.telesco\.pe)$/i;
const MAX_BYTES = 1_600_000;
const TIMEOUT_MS = 7000;
const TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();

// A pasted link → the canonical channel address, or null when it isn't a channel link.
function normalize(raw) {
  let s = String(raw || '').trim();
  if (!s || s.length > 300) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  let u; try { u = new URL(s); } catch (e) { return null; }
  if (u.username || u.password || (u.port && u.port !== '443')) return null;
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);
  if (YT_HOSTS.has(host)) {
    const p0 = parts[0] || '';
    if (/^@[A-Za-z0-9._-]{2,60}$/.test(decodeURIComponent(p0))) return { kind: 'youtube', url: 'https://www.youtube.com/' + decodeURIComponent(p0) };
    if (p0 === 'channel' && /^UC[A-Za-z0-9_-]{20,24}$/.test(parts[1] || '')) return { kind: 'youtube', url: 'https://www.youtube.com/channel/' + parts[1] };
    if ((p0 === 'c' || p0 === 'user') && /^[A-Za-z0-9._-]{2,60}$/.test(parts[1] || '')) return { kind: 'youtube', url: 'https://www.youtube.com/' + p0 + '/' + parts[1] };
    return null;
  }
  if (TG_HOSTS.has(host)) {
    let p = parts[0] === 's' ? parts.slice(1) : parts;
    const p0 = p[0] || '';
    if (/^\+[A-Za-z0-9_-]{6,64}$/.test(p0)) return { kind: 'telegram', url: 'https://t.me/' + p0 };
    if (p0 === 'joinchat' && /^[A-Za-z0-9_-]{6,64}$/.test(p[1] || '')) return { kind: 'telegram', url: 'https://t.me/joinchat/' + p[1] };
    if (/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(p0)) return { kind: 'telegram', url: 'https://t.me/' + p0 };
    return null;
  }
  return null;
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => { const c = parseInt(h, 16); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
    .replace(/&#(\d{1,7});/g, (m, d) => { const c = +d; return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''; })
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}
const clean = (s, max) => decodeEntities(s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function meta(html, key) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = html.match(new RegExp('<meta[^>]+(?:property|name|itemprop)=["\']' + k + '["\'][^>]*content=["\']([^"\']*)["\']', 'i'));
  if (a) return a[1];
  const b = html.match(new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name|itemprop)=["\']' + k + '["\']', 'i'));
  return b ? b[1] : '';
}
function safeImage(src) {
  try { const u = new URL(decodeEntities(src)); return u.protocol === 'https:' && IMG_HOST.test(u.hostname) ? u.toString().slice(0, 600) : ''; } catch (e) { return ''; }
}

function parseYoutube(html, url) {
  const out = { kind: 'youtube', url, title: '', image: '', desc: '', handle: '', stat: '', channelId: '' };
  out.title = clean(meta(html, 'og:title') || meta(html, 'name'), 90);
  out.image = safeImage(meta(html, 'og:image'));
  out.desc = clean(meta(html, 'og:description') || meta(html, 'description'), 300);
  const id = meta(html, 'identifier') || meta(html, 'channelId') ||
    ((html.match(/"(?:externalId|channelId)":"(UC[A-Za-z0-9_-]{20,24})"/) || [])[1]) ||
    ((html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{20,24})/i) || [])[1]) || '';
  if (/^UC[A-Za-z0-9_-]{20,24}$/.test(id)) out.channelId = id;
  const h = url.match(/youtube\.com\/(@[A-Za-z0-9._-]+)/) || html.match(/"canonicalBaseUrl":"\/(@[A-Za-z0-9._-]{2,60})"/);
  if (h) out.handle = h[1];
  const subs = html.match(/"(?:content|simpleText|label)":"([\d.,]+\s?[KMB]?)\s+subscribers?"/i);
  if (subs) out.stat = clean(subs[1], 12) + ' subscribers';
  return out;
}
function parseYoutubeFeed(xml) {
  const out = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g; let m;
  while ((m = re.exec(xml)) && out.length < 3) {
    const e = m[1];
    const id = (e.match(/<yt:videoId>([A-Za-z0-9_-]{11})<\/yt:videoId>/) || [])[1];
    if (!id) continue;
    out.push({ id, title: clean((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '', 120), at: Date.parse((e.match(/<published>([^<]+)<\/published>/) || [])[1] || '') || 0 });
  }
  return out;
}
function parseTelegram(html, url) {
  const out = { kind: 'telegram', url, title: '', image: '', desc: '', handle: '', stat: '' };
  out.title = clean(meta(html, 'og:title') || ((html.match(/<div class="tgme_page_title"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '').replace(/<[^>]+>/g, ''), 90);
  out.image = safeImage(meta(html, 'og:image'));
  out.desc = clean(meta(html, 'og:description'), 300);
  const extra = (html.match(/<div class="tgme_page_extra">([\s\S]*?)<\/div>/) || [])[1] || '';
  const ex = clean(extra.replace(/<[^>]+>/g, ''), 60);
  if (/\d/.test(ex)) out.stat = ex.split(',')[0].trim();          // "12 345 subscribers" / "1 024 members"
  else if (/^@/.test(ex)) out.handle = ex;
  const m = url.match(/t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})$/); if (m && !out.handle) out.handle = '@' + m[1];
  if (/^Telegram: (?:Contact|Join Group Chat|View) /i.test(out.title)) out.title = out.title.replace(/^Telegram: (?:Contact|Join Group Chat|View) /i, '');
  if (/^If you have Telegram/i.test(out.desc)) out.desc = '';
  return out;
}

// GET with a hard host allow-list on every hop, a timeout and a byte cap.
async function fetchText(url, hops) {
  hops = hops || 0;
  const u = new URL(url);
  if (u.protocol !== 'https:' || !FETCH_HOSTS.has(u.hostname.toLowerCase())) throw new Error('host not allowed');
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(u.toString(), {
      redirect: 'manual', signal: ctl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.8', 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5',
        'Cookie': 'SOCS=CAI; CONSENT=YES+1' }
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location'); if (!loc || hops >= 3) throw new Error('redirect');
      return fetchText(new URL(loc, u).toString(), hops + 1);
    }
    if (!res.ok) { const e = new Error('status ' + res.status); e.status = res.status; throw e; }
    const reader = res.body.getReader(); const chunks = []; let n = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; chunks.push(value); if (n >= MAX_BYTES) { try { await reader.cancel(); } catch (e) {} break; } }
    return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
  } finally { clearTimeout(t); }
}

async function preview(raw) {
  const norm = normalize(raw);
  if (!norm) { const e = new Error('Paste a YouTube channel link (youtube.com/@name) or a Telegram link (t.me/name).'); e.code = 'bad_link'; throw e; }
  const hit = cache.get(norm.url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  let data;
  if (norm.kind === 'youtube') {
    data = parseYoutube(await fetchText(norm.url), norm.url);
    data.latest = [];
    if (data.channelId) { try { data.latest = parseYoutubeFeed(await fetchText('https://www.youtube.com/feeds/videos.xml?channel_id=' + data.channelId)); } catch (e) {} }
  } else {
    data = parseTelegram(await fetchText(norm.url), norm.url);
  }
  if (!data.title) { const e = new Error('That page has no public channel details.'); e.code = 'no_channel'; throw e; }
  cache.set(norm.url, { at: Date.now(), data });
  if (cache.size > 400) cache.delete(cache.keys().next().value);
  return data;
}

module.exports = { preview, _test: { normalize, parseYoutube, parseYoutubeFeed, parseTelegram, safeImage, decodeEntities, fetchText } };
