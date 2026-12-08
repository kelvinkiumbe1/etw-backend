// Draws the chart in a review email as a PNG, with no image libraries: the
// equity line over the period on top, P&L per bar (day, week or month) below.
// No text in the picture; the email puts the labels in HTML next to it, so
// they stay sharp and readable in every mail app.
'use strict';
const zlib = require('zlib');

// the app's light theme: accent #57319b, green #12823f, red #dc2626, rails #ebeaed
const C = {
  bg: [255, 255, 255], grid: [235, 234, 237], zero: [205, 201, 214],
  line: [87, 49, 155], area: [87, 49, 155],
  up: [18, 130, 63], down: [220, 38, 38],
};

// ── PNG encoding ──
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ── a supersampled canvas: draw at SS×, average down for smooth edges ──
const SS = 3;
function canvas(w, h) {
  const W = w * SS, H = h * SS, px = new Float32Array(W * H * 3);
  for (let i = 0; i < W * H; i++) { px[i * 3] = C.bg[0]; px[i * 3 + 1] = C.bg[1]; px[i * 3 + 2] = C.bg[2]; }
  function blend(x, y, c, a) {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 3;
    px[i] += (c[0] - px[i]) * a; px[i + 1] += (c[1] - px[i + 1]) * a; px[i + 2] += (c[2] - px[i + 2]) * a;
  }
  function rect(x0, y0, x1, y1, c, a) {
    const ax = Math.round(Math.min(x0, x1) * SS), bx = Math.round(Math.max(x0, x1) * SS);
    const ay = Math.round(Math.min(y0, y1) * SS), by = Math.round(Math.max(y0, y1) * SS);
    for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) blend(x, y, c, a == null ? 1 : a);
  }
  // polygon fill (even-odd scanline), points in output pixels
  function poly(pts, c, a) {
    const P = pts.map(([x, y]) => [x * SS, y * SS]);
    let minY = Infinity, maxY = -Infinity; P.forEach(([, y]) => { minY = Math.min(minY, y); maxY = Math.max(maxY, y); });
    for (let y = Math.max(0, Math.floor(minY)); y <= Math.min(H - 1, Math.ceil(maxY)); y++) {
      const yc = y + 0.5, xs = [];
      for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
        const [xi, yi] = P[i], [xj, yj] = P[j];
        if ((yi > yc) !== (yj > yc)) xs.push(xi + (yc - yi) / (yj - yi) * (xj - xi));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) for (let x = Math.max(0, Math.ceil(xs[k] - 0.5)); x <= Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); x++) blend(x, y, c, a == null ? 1 : a);
    }
  }
  function disc(cx, cy, r, c) {
    const X = cx * SS, Y = cy * SS, R = r * SS;
    for (let y = Math.floor(Y - R); y <= Math.ceil(Y + R); y++) for (let x = Math.floor(X - R); x <= Math.ceil(X + R); x++) {
      const dx = x + 0.5 - X, dy = y + 0.5 - Y; if (dx * dx + dy * dy <= R * R) blend(x, y, c, 1);
    }
  }
  // thick polyline: a quad per segment, a disc per joint
  function line(pts, width, c) {
    const r = width / 2;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
      const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy) || 1, nx = -dy / L * r, ny = dx / L * r;
      poly([[x0 + nx, y0 + ny], [x1 + nx, y1 + ny], [x1 - nx, y1 - ny], [x0 - nx, y0 - ny]], c, 1);
      disc(x1, y1, r, c);
    }
    if (pts.length) disc(pts[0][0], pts[0][1], r, c);
  }
  function dashH(y, x0, x1, c) { for (let x = x0; x < x1; x += 6) rect(x, y - 0.5, Math.min(x + 3, x1), y + 0.5, c, 1); }
  function png() {
    const rgb = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) { const i = ((y * SS + sy) * W + x * SS + sx) * 3; r += px[i]; g += px[i + 1]; b += px[i + 2]; }
      const n = SS * SS, o = (y * w + x) * 3;
      rgb[o] = Math.round(r / n); rgb[o + 1] = Math.round(g / n); rgb[o + 2] = Math.round(b / n);
    }
    return encodePng(w, h, rgb);
  }
  return { rect, poly, line, disc, dashH, png };
}

// equity: running P&L after each trade (starting at 0); bars: P&L per bucket.
// Drawn at 2× for sharp display at 536 CSS px wide.
function reviewChartPng(equity, bars, opts) {
  const w = (opts && opts.width) || 1072, h = (opts && opts.height) || 400;
  const cv = canvas(w, h);
  const pad = 16, eqTop = pad, eqBot = Math.round(h * 0.62), barTop = eqBot + 22, barBot = h - pad;
  const X0 = pad, X1 = w - pad;

  // equity
  const E = [0].concat(equity.map(Number).filter((v) => isFinite(v)));
  let lo = Math.min(0, ...E), hi = Math.max(0, ...E); if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const m = (hi - lo) * 0.08; lo -= m; hi += m;
  const ey = (v) => eqBot - (v - lo) / (hi - lo) * (eqBot - eqTop);
  const ex = (i) => X0 + (E.length > 1 ? i / (E.length - 1) : 0.5) * (X1 - X0);
  for (let k = 1; k <= 3; k++) cv.rect(X0, eqTop + (eqBot - eqTop) * k / 4 - 0.5, X1, eqTop + (eqBot - eqTop) * k / 4 + 0.5, C.grid, 1);
  const pts = E.map((v, i) => [ex(i), ey(v)]);
  const zy = ey(0);
  cv.poly([[pts[0][0], zy]].concat(pts, [[pts[pts.length - 1][0], zy]]), C.area, 0.09);
  cv.dashH(zy, X0, X1, C.zero);
  cv.line(pts, 3.5, C.line);
  const end = pts[pts.length - 1]; cv.disc(end[0], end[1], 7, C.line); cv.disc(end[0], end[1], 3.5, C.bg);

  // bars
  const B = bars.map(Number).map((v) => (isFinite(v) ? v : 0));
  const amax = Math.max(1e-9, ...B.map(Math.abs));
  const hasNeg = B.some((v) => v < 0), hasPos = B.some((v) => v > 0);
  const base = hasNeg && hasPos ? barTop + (barBot - barTop) * (Math.max(...B) / (Math.max(...B) - Math.min(...B))) : hasNeg ? barTop : barBot;
  const span = hasNeg && hasPos ? (barBot - barTop) : (barBot - barTop);
  const scale = hasNeg && hasPos ? span / (Math.max(...B) - Math.min(...B)) : span / amax;
  const slot = (X1 - X0) / Math.max(1, B.length), bw = Math.max(3, Math.min(56, slot * 0.66));
  cv.rect(X0, base - 0.5, X1, base + 0.5, C.zero, 1);
  B.forEach((v, i) => {
    if (!v) return;
    const cx = X0 + slot * (i + 0.5), hgt = Math.max(2, Math.abs(v) * scale);
    if (v > 0) cv.rect(cx - bw / 2, base - hgt, cx + bw / 2, base, C.up, 1);
    else cv.rect(cx - bw / 2, base, cx + bw / 2, base + hgt, C.down, 1);
  });
  return cv.png();
}

module.exports = { reviewChartPng, encodePng };
