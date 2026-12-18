#!/usr/bin/env node
'use strict';
// Generates optimized brand/image assets in public/img from assets/brand.
// Requires dev dependencies (sharp; playwright is used for the social image if available).
// Usage: npm run build:assets
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'assets', 'brand');
const OUT = path.join(ROOT, 'public', 'img');
const NAVY = '#142536';
const WHITE = '#F4F2EC';

fs.mkdirSync(OUT, { recursive: true });

function svgBuf(name) { return fs.readFileSync(path.join(SRC, name)); }

async function squareIcon(size, { background = WHITE, padding = 0.14 } = {}) {
  const inner = Math.round(size * (1 - padding * 2));
  const icon = await sharp(svgBuf('icon.svg'), { density: 600 }).resize({ width: inner, height: inner, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  const base = sharp({ create: { width: size, height: size, channels: 4, background } });
  return base.composite([{ input: icon, gravity: 'center' }]).png({ compressionLevel: 9, palette: true }).toBuffer();
}

function ico(pngs) {
  // ICO container with embedded PNG images
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  const entries = []; let offset = 6 + 16 * pngs.length;
  for (const { size, buf } of pngs) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0); e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt8(0, 2); e.writeUInt8(0, 3); e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6);
    e.writeUInt32LE(buf.length, 8); e.writeUInt32LE(offset, 12);
    offset += buf.length; entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...pngs.map((p) => p.buf)]);
}

async function main() {
  // Vector logos (served as-is; tiny and crisp)
  for (const f of ['logo.svg', 'logo-reverse.svg', 'icon.svg', 'icon-reverse.svg']) {
    fs.copyFileSync(path.join(SRC, f), path.join(OUT, f));
  }
  // Raster logos
  await sharp(svgBuf('logo.svg'), { density: 300 }).resize({ width: 1200 }).png({ compressionLevel: 9, palette: true }).toFile(path.join(OUT, 'logo-1200.png'));
  await sharp(svgBuf('logo.svg'), { density: 300 }).resize({ width: 600 }).png({ compressionLevel: 9, palette: true }).toFile(path.join(OUT, 'logo-600.png'));
  await sharp(svgBuf('logo-reverse.svg'), { density: 300 }).resize({ width: 600 }).png({ compressionLevel: 9, palette: true }).toFile(path.join(OUT, 'logo-reverse-600.png'));
  // Email header logo (white wordmark on transparent; header cell is navy) — 2x for retina at 220px
  await sharp(svgBuf('logo-reverse.svg'), { density: 300 }).resize({ width: 440 }).flatten({ background: NAVY }).png({ compressionLevel: 9, palette: true }).toFile(path.join(OUT, 'logo-email.png'));
  // Square icons
  fs.writeFileSync(path.join(OUT, 'logo-512.png'), await squareIcon(512, { background: '#FFFFFF' }));
  fs.writeFileSync(path.join(OUT, 'icon-192.png'), await squareIcon(192));
  fs.writeFileSync(path.join(OUT, 'icon-512.png'), await squareIcon(512));
  fs.writeFileSync(path.join(OUT, 'icon-maskable-512.png'), await squareIcon(512, { padding: 0.22 }));
  fs.writeFileSync(path.join(OUT, 'apple-touch-icon.png'), await squareIcon(180, { padding: 0.12 }));
  const f16 = await squareIcon(16, { padding: 0.02 });
  const f32 = await squareIcon(32, { padding: 0.04 });
  const f48 = await squareIcon(48, { padding: 0.05 });
  fs.writeFileSync(path.join(ROOT, 'public', 'favicon.ico'), ico([{ size: 16, buf: f16 }, { size: 32, buf: f32 }, { size: 48, buf: f48 }]));

  // Product example photography (desktop hero) — cropped from the approved mockup artwork
  const photo = path.join(SRC, 'source', 'print-products-example.png');
  for (const w of [618, 480]) {
    await sharp(photo).resize({ width: w }).webp({ quality: 78, effort: 6 }).toFile(path.join(OUT, `print-products-example-${w}.webp`));
  }
  // Package thumbnails for the order form (cropped from the same sample artwork; shown ~60px, 2.4x)
  await sharp(photo).extract({ left: 362, top: 224, width: 254, height: 242 }).resize(144, 144, { fit: 'cover' }).webp({ quality: 74, effort: 6 }).toFile(path.join(OUT, 'pkg-door-hangers.webp'));
  await sharp(photo).extract({ left: 40, top: 6, width: 578, height: 476 }).resize(144, 144, { fit: 'cover', position: 'centre' }).webp({ quality: 74, effort: 6 }).toFile(path.join(OUT, 'pkg-jobsite.webp'));
  await sharp(photo).resize({ width: 618 }).jpeg({ quality: 78, mozjpeg: true, progressive: true }).toFile(path.join(OUT, 'print-products-example-618.jpg'));

  // Social sharing image (1200x630) rendered with Playwright so the brand fonts are used
  try {
    const { chromium } = require('playwright');
    const font = (f) => `data:font/woff2;base64,${fs.readFileSync(path.join(ROOT, 'public', 'fonts', f)).toString('base64')}`;
    const img = (f) => `data:image/${f.endsWith('.svg') ? 'svg+xml' : 'webp'};base64,${fs.readFileSync(path.join(OUT, f)).toString('base64')}`;
    const html = `<!DOCTYPE html><html><head><style>
      @font-face{font-family:B;src:url(${font('barlow-condensed-700.woff2')})}
      @font-face{font-family:I;src:url(${font('inter-600.woff2')})}
      *{margin:0;box-sizing:border-box} body{width:1200px;height:630px;background:${NAVY};color:#fff;font-family:B;overflow:hidden;position:relative}
      .top{position:absolute;left:0;right:0;top:0;height:112px;background:${WHITE};display:flex;align-items:center;padding:0 56px}
      .top img{height:64px}
      h1{position:absolute;left:56px;top:150px;font-size:84px;line-height:.95;text-transform:uppercase;width:560px}
      h1 span{color:#F36C21;display:block}
      .bar{position:absolute;left:56px;top:490px;width:120px;height:6px;background:#F36C21}
      .tag{position:absolute;left:56px;top:520px;font-family:I;font-size:24px;color:#E6E9EC;width:560px}
      .photo{position:absolute;right:40px;top:142px;width:520px;border-radius:4px}
      .strip{position:absolute;left:0;right:0;bottom:0;height:10px;background:#F36C21}
    </style></head><body>
      <div class="top"><img src="${img('logo.svg')}"></div>
      <h1>You run your business. <span>We handle the printing.</span></h1>
      <div class="bar"></div>
      <p class="tag">Design, printing &amp; delivery for contractors.</p>
      <img class="photo" src="${img('print-products-example-618.webp')}">
      <div class="strip"></div>
    </body></html>`;
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const shot = await page.screenshot({ type: 'png' });
    await browser.close();
    await sharp(shot).png({ compressionLevel: 9, palette: true, quality: 90 }).toFile(path.join(OUT, 'og-image.png'));
  } catch (err) {
    console.warn('Skipped og-image.png (Playwright unavailable):', err.message);
  }
  console.log('Assets written to public/img');
}

main().catch((err) => { console.error(err); process.exit(1); });
