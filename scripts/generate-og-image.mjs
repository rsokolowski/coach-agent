#!/usr/bin/env node
// Regenerate the Open Graph share image (src/app/opengraph-image.png).
// One-time dev step (host-only; needs the `playwright` devDependency + chromium).
// The output PNG is committed, so the app never runs this. Re-run after design changes.
//
//   node scripts/generate-og-image.mjs
//
// The template mirrors the landing hero (src/ui/landing/sections.tsx): same #0b0a12
// background, same radial glow, same wordmark + accent palette. Geist Sans is embedded
// as base64 so the render never depends on network fonts (which would fall back to serif).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium } from '@playwright/test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'src/app/opengraph-image.png');
const WIDTH = 1200;
const HEIGHT = 630;

const fontDir = path.join(root, 'node_modules/geist/dist/fonts/geist-sans');
const fontDataUri = (file) => {
  const b64 = readFileSync(path.join(fontDir, file)).toString('base64');
  return `data:font/woff2;base64,${b64}`;
};
const geistRegular = fontDataUri('Geist-Regular.woff2');
const geistBold = fontDataUri('Geist-Bold.woff2');

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  @font-face {
    font-family: 'Geist';
    font-weight: 400;
    font-style: normal;
    src: url('${geistRegular}') format('woff2');
  }
  @font-face {
    font-family: 'Geist';
    font-weight: 700;
    font-style: normal;
    src: url('${geistBold}') format('woff2');
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: ${WIDTH}px; height: ${HEIGHT}px; }
  body {
    font-family: 'Geist', sans-serif;
    background: #0b0a12;
    color: #fafafa;
    -webkit-font-smoothing: antialiased;
  }
  .frame {
    position: relative;
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    overflow: hidden;
    background: radial-gradient(120% 90% at 80% -20%, #3b2a6b 0%, #14101f 55%, #0b0a12 100%);
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: 0 88px;
  }
  .wordmark {
    position: absolute;
    top: 56px;
    left: 88px;
    font-size: 30px;
    font-weight: 700;
    letter-spacing: -0.01em;
    color: #e9e7f0;
  }
  .headline {
    font-size: 104px;
    font-weight: 700;
    line-height: 1.02;
    letter-spacing: -0.03em;
    color: #fafafa;
    max-width: 940px;
  }
  .headline .accent { color: #a78bfa; }
  .subtitle {
    margin-top: 34px;
    font-size: 32px;
    font-weight: 400;
    line-height: 1.4;
    letter-spacing: -0.01em;
    color: #bcb8cc;
    white-space: nowrap;
  }
</style>
</head>
<body>
  <div class="frame">
    <div class="wordmark">&#9670; Trener osobisty</div>
    <h1 class="headline">Zrealizuj <span class="accent">swój cel.</span></h1>
    <p class="subtitle">Osobisty trener, który układa plan i prowadzi Cię dzień po dniu.</p>
  </div>
</body>
</html>`;

async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
    });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const el = await page.$('.frame');
    await el.screenshot({ path: OUT });
  } finally {
    await browser.close();
  }

  // Assert exact OG dimensions: the platforms crop/reject anything off 1200x630.
  const buf = readFileSync(OUT);
  // PNG IHDR: width/height are big-endian uint32 at byte offsets 16 and 20.
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w !== WIDTH || h !== HEIGHT) {
    throw new Error(`OG image is ${w}x${h}, expected ${WIDTH}x${HEIGHT}`);
  }
  console.log(`Wrote ${path.relative(root, OUT)} (${w}x${h})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
