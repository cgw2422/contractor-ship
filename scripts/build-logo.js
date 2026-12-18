#!/usr/bin/env node
'use strict';
// Builds the vector logo files in assets/brand from clean geometry:
//   logo.svg          full colour (navy CONTRACTOR, orange PRINT SUPPLY, navy/orange icon)
//   logo-reverse.svg  for dark backgrounds (white CONTRACTOR + icon frame, orange PRINT SUPPLY)
//   icon.svg / icon-reverse.svg  the stacked-sheets mark alone (favicon, app icons)
// The stacked-sheets icon keeps the corner points of the original artwork (assets/brand/source),
// straightened; the wordmark is drawn as bold condensed block letters with every enclosed
// counter (O, R, A, P) cut out, so it stays transparent on any background.
// Usage: node scripts/build-logo.js && npm run build:assets
const fs = require('fs');
const path = require('path');

const NAVY = '#142536';
const ORANGE = '#F36C21';
const WHITE = '#FFFFFF';
const OUT = path.join(__dirname, '..', 'assets', 'brand');

const f = (n) => String(Math.round(n * 10) / 10);

/** Polygon with per-vertex rounded corners. pts: [[x, y, r?], ...] */
function poly(pts, dx = 0, dy = 0) {
  const n = pts.length;
  const P = pts.map(([x, y, r = 0]) => ({ x: x + dx, y: y + dy, r }));
  let d = '';
  P.forEach((p, i) => {
    const a = P[(i - 1 + n) % n];
    const b = P[(i + 1) % n];
    const la = Math.hypot(a.x - p.x, a.y - p.y);
    const lb = Math.hypot(b.x - p.x, b.y - p.y);
    const c = Math.min(p.r, la / 2, lb / 2);
    if (c <= 0) { d += `${i ? 'L' : 'M'}${f(p.x)} ${f(p.y)}`; return; }
    const A = { x: p.x + ((a.x - p.x) / la) * c, y: p.y + ((a.y - p.y) / la) * c };
    const B = { x: p.x + ((b.x - p.x) / lb) * c, y: p.y + ((b.y - p.y) / lb) * c };
    d += `${i ? 'L' : 'M'}${f(A.x)} ${f(A.y)}Q${f(p.x)} ${f(p.y)} ${f(B.x)} ${f(B.y)}`;
  });
  return d + 'Z';
}
const rect = (x0, y0, x1, y1, r = 0) => [[x0, y0, r], [x1, y0, r], [x1, y1, r], [x0, y1, r]];

// ---- Letters: each returns { w, shapes: [polygon points...] } (first = outline, rest = counters)
// m = metrics { H, s (stem), t (bar), R (outer radius), r (inner radius), k (small corner) }
const L = {
  C: (w, m) => {
    const { H, s, t, R, r, k } = m; const e = Math.round(H * 0.33);
    return [[[0, 0, R], [w, 0, R], [w, e, k], [w - s, e, k], [w - s, t, r], [s, t, r], [s, H - t, r], [w - s, H - t, r], [w - s, H - e, k], [w, H - e, k], [w, H, R], [0, H, R]]];
  },
  O: (w, m) => [rect(0, 0, w, m.H, m.R), rect(m.s, m.t, w - m.s, m.H - m.t, m.r)],
  N: (w, m) => {
    const { H, s, k } = m; const j = 4;
    return [[[0, 0, k], [s + j, 0, 0], [w - s, H * 0.6, 0], [w - s, 0, 0], [w, 0, k], [w, H, k], [w - s - j, H, 0], [s, H * 0.4, 0], [s, H, 0], [0, H, k]]];
  },
  T: (w, m) => {
    const { H, s, t, k } = m; const a = (w - s) / 2;
    return [[[0, 0, k], [w, 0, k], [w, t, k], [a + s, t, 0], [a + s, H, k], [a, H, k], [a, t, 0], [0, t, k]]];
  },
  R: (w, m) => {
    const { H, s, t, R, r, k } = m; const b = Math.round(H * 0.62);
    return [
      [[0, 0, k], [w, 0, R], [w, b - 10, R * 0.7], [w - 16, b + 2, 0], [w + 2, H, k], [w - s - 6, H, k], [s + 8, b + 2, 0], [s, b + 2, 0], [s, H, k], [0, H, k]],
      rect(s, t, w - s, b + 2 - t, r),
    ];
  },
  A: (w, m) => {
    // Flat-topped A: narrow top, pointed counter above a high crossbar, open notch between the legs.
    const { H, k } = m; const top = w * 0.36;
    const cbTop = Math.round(H * 0.62); const cbBot = Math.round(H * 0.82);
    const c = w / 2;
    return [
      [[top, 0, k], [w - top, 0, k], [w + 2, H, k], [c + 19, H, k], [c + 15, cbBot, 0], [c - 15, cbBot, 0], [c - 19, H, k], [-2, H, k]],
      [[c - 2, Math.round(H * 0.28), 1], [c + 2, Math.round(H * 0.28), 1], [c + 11, cbTop, 1], [c - 11, cbTop, 1]],
    ];
  },
  P: (w, m) => {
    const { H, s, t, R, r, k } = m; const b = Math.round(H * 0.64);
    return [[[0, 0, k], [w, 0, R], [w, b, R], [s, b, 0], [s, H, k], [0, H, k]], rect(s, t, w - s, b - t, r)];
  },
  I: (w, m) => [rect(0, 0, w, m.H, m.k)],
  S: (w, m) => {
    const { H, s, t, R, r, k } = m; const e = Math.round(H * 0.3); const m1 = (H - t) / 2; const m2 = m1 + t;
    return [[[0, 0, R], [w, 0, R], [w, e, k], [w - s, e, k], [w - s, t, r], [s, t, r], [s, m1, r], [w, m1, R], [w, H, R], [0, H, R], [0, H - e, k], [s, H - e, k], [s, H - t, r], [w - s, H - t, r], [w - s, m2, r], [0, m2, R]]];
  },
  U: (w, m) => {
    const { H, s, t, R, r, k } = m;
    return [[[0, 0, k], [s, 0, k], [s, H - t, r], [w - s, H - t, r], [w - s, 0, k], [w, 0, k], [w, H, R], [0, H, R]]];
  },
  L: (w, m) => {
    const { H, s, t, k } = m;
    return [[[0, 0, k], [s, 0, k], [s, H - t, 0], [w, H - t, k], [w, H, k], [0, H, k]]];
  },
  Y: (w, m) => {
    const { H, s, k } = m; const a = (w - s) / 2; const fork = H * 0.58;
    return [[[0, 0, k], [s + 4, 0, k], [w / 2, H * 0.36, 0], [w - s - 4, 0, k], [w, 0, k], [a + s, fork, 0], [a + s, H, k], [a, H, k], [a, fork, 0]]];
  },
};

/** Lays out a word row to exactly `width`; widths are relative weights, ' ' is a word space. */
function row(text, { x, y, width, gap, space, weights, metrics }) {
  const chars = [...text];
  const letters = chars.filter((c) => c !== ' ');
  const spaces = chars.length - letters.length;
  const fixed = letters.filter((c) => c === 'I').length * metrics.s;
  const totalW = letters.reduce((a, c) => a + (c === 'I' ? 0 : weights[c] || 1), 0);
  const unit = (width - fixed - gap * (letters.length - 1) - space * spaces) / totalW;
  let cx = x; let d = '';
  chars.forEach((c, i) => {
    if (c === ' ') { cx += space; return; }
    const w = c === 'I' ? metrics.s : unit * (weights[c] || 1);
    for (const shape of L[c](w, metrics)) d += poly(shape, cx, y);
    cx += w + (chars[i + 1] && chars[i + 1] !== ' ' ? gap : 0);
  });
  return d;
}

// ---- Icon (corner points from the original artwork, straightened) ----
const ICON = {
  frame: [
    poly([[215, 160], [551, 160], [526, 226], [607, 227], [492, 513], [127, 513], [150, 457], [71, 457]]),
    poly([[229.5, 182], [518, 182], [414, 437], [106, 437]]),
    poly([[519, 250], [572.5, 250], [476, 491.5], [161, 491.5], [175, 459], [431, 459]]),
  ].join(''),
  fill: poly([[247, 207], [479, 207], [395, 411], [148, 411]]),
};

// ---- Wordmark ----
const X0 = 656; const WIDTH = 1266;
const top = row('CONTRACTOR', {
  x: X0, y: 160, width: WIDTH, gap: 15, space: 0, weights: { A: 1.18 },
  metrics: { H: 172, s: 44, t: 37, R: 20, r: 6, k: 3 },
});
const bottom = row('PRINT SUPPLY', {
  x: X0, y: 360, width: WIDTH, gap: 15, space: 40, weights: { L: 0.9, Y: 1.2 },
  metrics: { H: 140, s: 39, t: 30, R: 16, r: 5, k: 3 },
});

const VB = '71 160 1855 353';
function svg({ viewBox, w, h, body }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${w}" height="${h}" role="img" aria-label="Contractor Print Supply"><title>Contractor Print Supply</title>${body}</svg>\n`;
}
const p = (fill, d) => `<path fill="${fill}" fill-rule="evenodd" d="${d}"/>`;

const files = {
  'logo.svg': svg({ viewBox: VB, w: 1855, h: 353, body: p(NAVY, ICON.frame) + p(ORANGE, ICON.fill) + p(NAVY, top) + p(ORANGE, bottom) }),
  'logo-reverse.svg': svg({ viewBox: VB, w: 1855, h: 353, body: p(WHITE, ICON.frame) + p(ORANGE, ICON.fill) + p(WHITE, top) + p(ORANGE, bottom) }),
  'icon.svg': svg({ viewBox: '71 160 536 353', w: 536, h: 353, body: p(NAVY, ICON.frame) + p(ORANGE, ICON.fill) }),
  'icon-reverse.svg': svg({ viewBox: '71 160 536 353', w: 536, h: 353, body: p(WHITE, ICON.frame) + p(ORANGE, ICON.fill) }),
};
for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(OUT, name), content);
console.log('wrote', Object.keys(files).join(', '));
