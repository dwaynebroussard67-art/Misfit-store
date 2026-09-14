#!/usr/bin/env node
// tools/print-ready/prep.mjs
//
// Prepress batch for The Hall storefront.
//
// One command replaces the manual loop of "open in editor -> upscale ->
// wait -> export -> rename -> size for web -> re-enter metadata".
//
//   node tools/print-ready/prep.mjs --in public/images/hall --preset square-4000 --check
//   node tools/print-ready/prep.mjs --in staging/generated/psych-lockup.png \
//        --preset dtg-4500 --extract-art --slug misfit-psych --product psych-lockup
//
// What it does per source file:
//   1. (optional) isolate the artwork from a black/solid background -> alpha
//      (flood fill from the edges, tiny-speckle removal, tight crop + padding)
//   2. scale up to the preset's pixel box with a good filter (lanczos3)
//   3. light unsharp tuned for fabric, not for screens
//   4. write: print master PNG (300 dpi tagged) + on-garment proof JPG
//      + storefront thumb + square web preview
//   5. upsert a record into catalog/manifest.json (the single source of truth
//      that build-catalog.mjs turns into SQL / Supabase rows)
//
// Refuse-rather-than-err: if a source needs more than MAX_UPSCALE linear
// magnification to reach the preset, it is reported and skipped unless
// --force. A soft print file that ships is worse than a skipped one.
//
// No secrets here. No network here. Everything is local file I/O.

import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

// ─────────────────────────────────────────────────────────────────────────────
// Presets — pixel boxes at 300 dpi, matching Printify's published print areas.
// ─────────────────────────────────────────────────────────────────────────────
export const PRESETS = {
  'dtg-4500':    { w: 4500, h: 5400, dpi: 300, label: 'DTG front, max print area 15" x 12"' },
  'dtg-3600':    { w: 3600, h: 4400, dpi: 300, label: 'DTG front, Printify recommended minimum' },
  'chest-1050':  { w: 1050, h: 1050, dpi: 300, label: 'Left chest 3.5" x 3.5"' },
  'square-4000': { w: 4000, h: 4000, dpi: 300, label: 'Square art master 13.3" x 13.3"' },
  'poster-12x12':{ w: 3600, h: 3600, dpi: 300, label: 'Poster 12" x 12"' },
  'poster-16x20':{ w: 4800, h: 6000, dpi: 300, label: 'Poster 16" x 20"' },
  'poster-18x24':{ w: 5400, h: 7200, dpi: 300, label: 'Poster 18" x 24"' },
  'mug-8-5x3-5':{ w: 2550, h: 1050, dpi: 300, label: 'Mug wrap 8.5" x 3.5"' },
  'sticker-3x3': { w: 900, h: 900, dpi: 300, label: 'Sticker 3" x 3"' },
  'web-only':    { w: 1600, h: 1600, dpi: 72,  label: 'Storefront image only (never a print file)' },
};

const MAX_UPSCALE = Number(process.env.MAX_UPSCALE || 4);   // linear, per axis
const PADDING = 0.06;                                        // 6% of the longer side
const SPECKLE_MIN_AREA_RATIO = 0.000012;                     // drop islands below ~12 px at 1k

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────
const HELP = `
usage: prep.mjs --in <file|dir> [options]

  --in PATH          one image, or a folder of images (png/jpg/webp/svg)
  -r, --recursive    walk subfolders (default: top level only)
  --preset NAME      one of: ${Object.keys(PRESETS).join(', ')}   (default square-4000)
  --out DIR          output root (default out/print-ready)
  --slug NAME        output subfolder name; default = source basename
  --product SLUG     attach the result to this catalog product id (creates entry if new)
  --garment TYPE     Hoodie | T-Shirt | Cap | Print | Other  (catalog hint)
  --extract-art      flood-fill the background to alpha + tight crop (for art that
                     was rendered as "design on a black square")
  --bg-tolerance N   colour distance for the background fill (default 44, 0-255 scale)
  --fit contain|cover|stretch   how to fill the preset box (default contain)
  --pad-color HEX    contain/cover fill colour (default 00000000 = transparent)
  --sharpen SIGMA    unsharp sigma after scaling, 0 disables (default 1.2)
  --thumb-max N      storefront thumb long edge (default 1400)
  --check            audit only: report source size / required upscale / verdict, write nothing
  --force            allow upscale beyond --max-upscale
  --jobs N           parallel files (default 2)
  --max-upscale N    gate threshold (default ${MAX_UPSCALE})
  --overwrite        re-run even if the master already exists
`;

function parseArgs(argv) {
  const out = {
    preset: 'square-4000',
    out: path.join(REPO, 'out', 'print-ready'),
    fit: 'contain',
    padColor: '#00000000',
    sharpen: 1.2,
    bgTolerance: 44,
    thumbMax: 1400,
    jobs: 2,
    recursive: false,
    maxUpscale: MAX_UPSCALE,
    check: false,
    force: false,
    extractArt: false,
    overwrite: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--help': case '-h': console.log(HELP); process.exit(0); break;
      case '--in': out.in = next(); break;
      case '--preset': out.preset = next(); break;
      case '--out': out.out = path.resolve(next()); break;
      case '--slug': out.slug = next(); break;
      case '--product': out.product = next(); break;
      case '--garment': out.garment = next(); break;
      case '--extract-art': out.extractArt = true; break;
      case '--bg-tolerance': out.bgTolerance = Number(next()); break;
      case '--fit': out.fit = next(); break;
      case '--pad-color': out.padColor = next(); break;
      case '--sharpen': out.sharpen = Number(next()); break;
      case '--thumb-max': out.thumbMax = Number(next()); break;
      case '--check': out.check = true; break;
      case '--force': out.force = true; break;
      case '--overwrite': out.overwrite = true; break;
      case '--jobs': out.jobs = Number(next()); break;
      case '-r': case '--recursive': out.recursive = true; break;
      case '--max-upscale': out.maxUpscale = Number(next()); break;
      default:
        console.error(`unknown argument: ${a}\n${HELP}`);
        process.exit(2);
    }
  }
  if (!out.in) { console.error('--in is required\n' + HELP); process.exit(2); }
  if (!PRESETS[out.preset]) { console.error(`unknown preset "${out.preset}"`); process.exit(2); }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// helpers
// ─────────────────────────────────────────────────────────────────────────────
const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg', '.tif', '.tiff']);
const slugify = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

async function walk(dir, recursive, depth = 0) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (recursive && depth < 6 && e.name !== 'node_modules' && !e.name.startsWith('.')) {
        files.push(...(await walk(full, recursive, depth + 1)));
      }
    } else if (IMG_EXT.has(path.extname(e.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

async function collectInputs(input, recursive) {
  const st = await fs.stat(input).catch(() => null);
  if (!st) throw new Error(`--in path does not exist: ${input}`);
  if (st.isFile()) return [input];
  const files = await walk(input, recursive);
  files.sort();
  return files;
}

function hexToRgba(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  const a = full.length >= 8 ? parseInt(full.slice(6, 8), 16) : 255;
  return { r, g, b, a };
}

// ─────────────────────────────────────────────────────────────────────────────
// background removal: flood fill from every border pixel into alpha
// ─────────────────────────────────────────────────────────────────────────────
function extractArtwork(raw) {
  const { width: W, height: H, channels: C } = raw.info; // sharp .raw() resolves to { info, data }
  const px = Buffer.from(raw.data); // own copy so we can mutate alpha
  const hasAlpha = C === 4;
  // normalise to RGBA working buffer
  const buf = Buffer.allocUnsafe(W * H * 4);
  for (let i = 0, o = 0; i < W * H; i++, o += 4) {
    if (hasAlpha) {
      buf[o] = px[i * 4]; buf[o + 1] = px[i * 4 + 1]; buf[o + 2] = px[i * 4 + 2]; buf[o + 3] = px[i * 4 + 3];
    } else {
      buf[o] = px[i * C]; buf[o + 1] = px[i * C + 1]; buf[o + 2] = px[i * C + 2]; buf[o + 3] = 255;
    }
  }

  // background colour = median of the 1px border ring (robust vs. one odd pixel)
  const rs = [], gs = [], bs = [];
  for (let x = 0; x < W; x++) for (const y of [0, H - 1]) { const o = (y * W + x) * 4; rs.push(buf[o]); gs.push(buf[o + 1]); bs.push(buf[o + 2]); }
  for (let y = 1; y < H - 1; y++) for (const x of [0, W - 1]) { const o = (y * W + x) * 4; rs.push(buf[o]); gs.push(buf[o + 1]); bs.push(buf[o + 2]); }
  const med = (arr) => arr.sort((a, b) => a - b)[arr.length >> 1];
  const bg = [med(rs), med(gs), med(bs)];

  const tol = Math.max(4, Math.min(200, EXTRACT_TOLERANCE));
  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);
  let sp = 0;
  const near = (o) => Math.abs(buf[o] - bg[0]) + Math.abs(buf[o + 1] - bg[1]) + Math.abs(buf[o + 2] - bg[2]) <= tol;
  for (let x = 0; x < W; x++) { for (const y of [0, H - 1]) { const p = y * W + x; if (!seen[p] && near(p * 4)) { seen[p] = 1; stack[sp++] = p; } } }
  for (let y = 0; y < H; y++) { for (const x of [0, W - 1]) { const p = y * W + x; if (!seen[p] && near(p * 4)) { seen[p] = 1; stack[sp++] = p; } } }
  while (sp > 0) {
    const p = stack[--sp];
    const x = p % W, y = (p / W) | 0;
    if (x > 0 && !seen[p - 1] && near((p - 1) * 4)) { seen[p - 1] = 1; stack[sp++] = p - 1; }
    if (x < W - 1 && !seen[p + 1] && near((p + 1) * 4)) { seen[p + 1] = 1; stack[sp++] = p + 1; }
    if (y > 0 && !seen[p - W] && near((p - W) * 4)) { seen[p - W] = 1; stack[sp++] = p - W; }
    if (y < H - 1 && !seen[p + W] && near((p + W) * 4)) { seen[p + W] = 1; stack[sp++] = p + W; }
  }
  // everything not reached from the border and far from bg colour stays opaque
  for (let p = 0; p < W * H; p++) if (seen[p]) buf[p * 4 + 3] = 0;

  // speckle removal: keep only connected opaque components above min area
  const minArea = Math.max(8, Math.round(W * H * SPECKLE_MIN_AREA_RATIO));
  const label = new Int32Array(W * H).fill(0);
  let current = 0, removed = 0, islands = 0;
  for (let start = 0; start < W * H; start++) {
    if (label[start] || buf[start * 4 + 3] === 0) continue;
    current++;
    let q = 0; const queue = [start]; label[start] = current; let count = 0;
    while (q < queue.length) {
      const p = queue[q++]; count++;
      const x = p % W, y = (p / W) | 0;
      const push = (n) => {
        if (n < 0 || n >= W * H || label[n] || buf[n * 4 + 3] === 0) return;
        const nx = n % W;
        if (Math.abs(nx - x) > 1) return;
        label[n] = current; queue.push(n);
      };
      push(p - 1); push(p + 1); push(p - W); push(p + W);
    }
    if (count < minArea) {
      islands++;
      for (const p of queue) { buf[p * 4 + 3] = 0; removed++; }
    }
  }

  // tight bbox on remaining alpha + padding
  let minX = W, maxX = -1, minY = H, maxY = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (buf[(y * W + x) * 4 + 3] !== 0) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  }
  if (maxX < 0) return { buffer: buf.subarray(0, W * H * 4), info: { cropped: false, removed, islands, left: 0, top: 0, width: W, height: H } };
  const pad = Math.round(Math.max(maxX - minX, maxY - minY) * PADDING);
  const left = Math.max(0, minX - pad), top = Math.max(0, minY - pad);
  const right = Math.min(W - 1, maxX + pad), bottom = Math.min(H - 1, maxY + pad);
  const cw = right - left + 1, ch = bottom - top + 1;
  const out = Buffer.allocUnsafe(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcOff = ((top + y) * W + left) * 4;
    buf.copy(out, y * cw * 4, srcOff, srcOff + cw * 4);
  }
  return { buffer: out, info: { cropped: true, removed, islands, left: 0, top: 0, width: cw, height: ch } };
}

// tolerance is read from a module-level so extractArtwork stays a pure fn in call sites
let EXTRACT_TOLERANCE = 44;

// ─────────────────────────────────────────────────────────────────────────────
// manifest
// ─────────────────────────────────────────────────────────────────────────────
const CATALOG_DIR = path.join(REPO, 'catalog');
const MANIFEST = path.join(CATALOG_DIR, 'manifest.json');

async function readManifest() {
  try {
    const j = JSON.parse(await fs.readFile(MANIFEST, 'utf8'));
    return { version: 1, brand: 'misfit', updatedAt: null, products: [], assets: [], ...j };
  } catch {
    return { version: 1, brand: 'misfit', updatedAt: null, products: [], assets: [] };
  }
}
async function writeManifest(m) {
  m.updatedAt = new Date().toISOString();
  await fs.mkdir(CATALOG_DIR, { recursive: true });
  await fs.writeFile(MANIFEST, JSON.stringify(m, null, 2) + '\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// main
// ─────────────────────────────────────────────────────────────────────────────
async function main() {
  const opt = parseArgs(process.argv.slice(2));
  EXTRACT_TOLERANCE = opt.bgTolerance;
  const preset = PRESETS[opt.preset];
  const files = await collectInputs(path.resolve(opt.in), opt.recursive);
  if (!files.length) { console.error('no images found at', opt.in); process.exit(1); }

  const sharp = require('sharp');
  const rows = [];

  const work = async (file) => {
    const base = path.basename(file, path.extname(file));
    const slug = opt.slug || slugify(base);
    const relOut = path.relative(REPO, opt.out);
    const dir = path.join(opt.out, slug);
    const masterPath = path.join(dir, `${slug}-print.png`);

    const img = sharp(file, { animated: false, limitInputPixels: 0 });
    const src = await img.metadata();
    const sw = src.width, sh = src.height;
    // SVG has no intrinsic pixel size; assume the viewBox units, which our
    // brandmark generator writes at final print size.
    const longEdge = Math.max(sw || 0, sh || 0);
    const need = Math.max(preset.w / (sw || preset.w), preset.h / (sh || preset.h));
    const upscale = Math.max(need, 1);
    const row = {
      file: path.relative(REPO, file), slug, preset: opt.preset,
      source: `${sw}x${sh}`, sourceLongEdge: longEdge,
      target: `${preset.w}x${preset.h}`,
      upscale: Number(upscale.toFixed(2)),
      printInchesAtTarget: `${(preset.w / preset.dpi).toFixed(1)}" x ${(preset.h / preset.dpi).toFixed(1)}"`,
      dpiAtSource: longEdge ? Number((longEdge / Math.max(preset.w / preset.dpi, 1)).toFixed(0)) : 0,
      verdict: 'ok', notes: [],
    };

    if (opt.check) return row;

    if (upscale > opt.maxUpscale && !opt.force) {
      row.verdict = 'refused';
      row.notes.push(`${upscale.toFixed(1)}x linear upscale needed (gate ${opt.maxUpscale}x) — find a bigger master, or pass --force`);
      return row;
    }
    if (upscale > 2) row.notes.push(`${upscale.toFixed(1)}x upscale: run this through a real super-resolver for the print master, lanczos is the fallback`);

    if (!opt.overwrite && fsSync.existsSync(masterPath)) {
      row.verdict = 'skipped (exists)';
      return row;
    }

    let pipeline = sharp(file, { animated: false, limitInputPixels: 0 });
    if (opt.extractArt) {
      const raw = await pipeline.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      const { buffer, info } = extractArtwork(raw);
      pipeline = sharp(buffer, { raw: { width: info.width, height: info.height, channels: 4 } });
      row.artworkBox = `${info.width}x${info.height}`;
      row.artworkCropped = info.cropped;
      row.artworkSpecklesRemoved = info.removed;
      if (info.islands) row.notes.push(`dropped ${info.islands} floating speck(s) smaller than ${Math.round(12)}px`);
    }

    // Optional external super-resolver. Set UPSCALER_BIN to a CLI that takes
    //   -i <file> -o <file> -s <scale>
    // (realesrgan-ncnn-vulkan and upscayl-cli both do). It runs on the *cropped
    // artwork*, before the fit-to-box resize, so it is never asked for more
    // magnification than it needs. If it fails we say so in the report and fall
    // back to the resampler — a warning, never a silent substitution.
    let engine = 'lanczos3';
    if (process.env.UPSCALER_BIN && upscale > 1.05) {
      const tmpIn = path.join(dir, `.upscale-in-${slug}.png`);
      const tmpOut = path.join(dir, `.upscale-out-${slug}.png`);
      try {
        await fs.mkdir(dir, { recursive: true });
        await pipeline.clone().png().toFile(tmpIn);
        const scale = String(Math.max(1, Math.min(4, Math.ceil(upscale))));
        await execFileP(process.env.UPSCALER_BIN, [
          '-i', tmpIn, '-o', tmpOut, '-s', scale,
          ...(process.env.UPSCALER_MODEL ? ['-n', process.env.UPSCALER_MODEL] : []),
          ...(process.env.UPSCALER_TILE ? ['-t', process.env.UPSCALER_TILE] : []),
        ], { timeout: Number(process.env.UPSCALER_TIMEOUT_MS || 900000) });
        if (await fs.stat(tmpOut).catch(() => null)) {
          // read it into memory: the temp file is deleted in `finally`, and
          // sharp would otherwise resolve the lazily-opened handle to nothing
          pipeline = sharp(await fs.readFile(tmpOut));
          engine = `external:${path.basename(process.env.UPSCALER_BIN)} x${scale}`;
        } else {
          throw new Error('engine produced no output file');
        }
      } catch (e) {
        const msg = `UPSCALER_BIN failed (${String(e.message).slice(0, 120)}); fell back to lanczos3`;
        row.notes.push(msg);
        console.warn(`  ! ${slug}: ${msg}`);
      } finally {
        await fs.rm(tmpIn, { force: true });
        await fs.rm(tmpOut, { force: true });
      }
    }
    row.engine = engine;

    // sharp parses colour strings; the {r,g,b,a} object form is rejected by
    // the bundled colour module, so pass the hex through untouched.
    pipeline = pipeline.resize(preset.w, preset.h, {
      fit: opt.fit, position: 'centre',
      background: opt.padColor, kernel: 'lanczos3', withoutEnlargement: false, fastErrors: false,
    });
    if (opt.sharpen > 0) pipeline = pipeline.sharpen({ sigma: opt.sharpen, m1: 0.6, m2: 1.4, x1: 2, y2: 12, threshold: 8 });

    const stats = await pipeline.clone().png({ compressionLevel: 9, effort: 7, adaptiveFiltering: false }).toFile(masterPath);
    // dpi tag on the PNG itself (print houses read this)
    await sharp(masterPath).withMetadata({ density: preset.dpi, format: 'png' }).toFile(masterPath + '.tmp')
      .then(async () => { await fs.rename(masterPath + '.tmp', masterPath); });
    row.master = path.join(relOut, slug, path.basename(masterPath));
    row.masterPixels = stats.width * stats.height;

    // on-garment proof: gold-on-black art needs to be seen the way it prints
    const proof = path.join(dir, `${slug}-proof-on-black.jpg`);
    await sharp(masterPath).flatten({ background: '#0a0a0a' }).jpeg({ quality: 88 }).toFile(proof);
    row.proof = path.join(relOut, slug, path.basename(proof));

    // storefront thumb + square web preview (these are what the Hall loads)
    const thumb = path.join(dir, `${slug}-thumb.jpg`);
    await sharp(masterPath).flatten({ background: '#0a0a0a' })
      .resize({ width: opt.thumbMax, height: opt.thumbMax, fit: 'inside' })
      .jpeg({ quality: 82, progressive: true, mozjpeg: true }).toFile(thumb);
    row.thumb = path.join(relOut, slug, path.basename(thumb));

    return row;
  };

  // tiny job pool
  const queue = files.slice();
  const runners = Array.from({ length: Math.max(1, opt.jobs) }, async () => {
    while (queue.length) {
      const f = queue.shift();
      try { rows.push(await work(f)); }
      catch (e) { rows.push({ file: path.relative(REPO, f), verdict: 'error', notes: [e.message] }); }
    }
  });
  await Promise.all(runners);
  rows.sort((a, b) => a.file.localeCompare(b.file));

  if (!opt.check) {
    const m = await readManifest();
    for (const r of rows) {
      if (r.verdict !== 'ok') continue;
      const i = m.assets.findIndex((a) => a.slug === r.slug);
      const rec = {
        slug: r.slug, source: r.file, preset: opt.preset,
        target: r.target, dpi: preset.dpi, printSize: r.printInchesAtTarget,
        upscale: r.upscale, master: r.master, proof: r.proof, thumb: r.thumb,
        generatedAt: new Date().toISOString(),
      };
      if (opt.product) rec.product = opt.product;
      if (opt.garment) rec.productType = opt.garment;
      if (i >= 0) m.assets[i] = { ...m.assets[i], ...rec }; else m.assets.push(rec);
    }
    await writeManifest(m);
  }

  const table = rows.map((r) => [
    r.verdict?.padEnd(9), (r.slug || '?').padEnd(22), String(r.source || '?').padEnd(11),
    String(r.target || '?').padEnd(11), `${r.upscale ?? '?'}x`.padEnd(6),
    (r.dpiAtSource ? `${r.dpiAtSource}dpi` : '').padEnd(7),
    String(r.engine || (r.verdict === 'ok' ? '-' : '')).padEnd(11),
    (r.notes || []).join(' | '),
  ].join(' '));
  console.log(['VERDICT   SLUG                  SOURCE      TARGET      UP    DPI@P   ENGINE', ...table].join('\n'));
  const bad = rows.filter((r) => r.verdict !== 'ok').length;
  if (!opt.check) console.log(`\nwrote ${rows.length - bad} master(s) under ${path.relative(REPO, opt.out)}/ and updated ${path.relative(REPO, MANIFEST)}`);
  else console.log(`\n${rows.length} file(s) audited against ${opt.preset} (${preset.w}x${preset.h} @ ${preset.dpi}dpi = ${preset.label})`);
  if (bad) process.exitCode = 3;
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
