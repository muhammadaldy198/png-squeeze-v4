// main.ts — Orkestrator png-squeeze v4.
// Membaca /input/<id>/image.png, memilih bentuk + filter terbaik,
// mengompresi dengan DEFLATE kelas-zopfli di WASM + pencarian filter
// per-band, menulis /output/<id>/image.png (pixel-exact, deterministik).
//
// Arsitektur (semua angka diukur 28 Nov 2026 pada practice set kit):
//   1. Pipeline depan JS v1/v2 (decode PNG, reduksi colour type,
//      kandidat filter fixed 0-4 + minsum, screening zlib-6) — dipakai
//      ulang, karena ranking zlib-6 terbukti memilih pemenang L12 di 8/8
//      instance (re-ranking top-6 dengan L12 memberi +1 byte total).
//   2. Encoder utama: libdeflate level 12 DALAM WASM yang di-commit
//      (libdeflate.wasm, 64.167 byte). Pada practice: 766.371 (8,5 dtk),
//      mengalahkan zopfli-1 (771.428, 85 dtk) pada data rich dan hanya
//      kalah tipis dari zopfli-5 (780.242, 157 dtk — TIDAK muat di wall).
//   3. Pencarian filter per-band (descent.mjs, juri libdeflate L6):
//      +9.636 poin practice (766.371 -> ~776 ribu). Juri L6 murah;
//      hasilnya diverifikasi L9 sebelum dipakai.
//   4. Fallback: zopfli-1 WASM (zopfli.wasm, 64.083 byte) bila libdeflate
//      gagal; lalu deflate JS v2 (deflate.mjs); lalu zlib-9 (di png.mjs).
//      Zopfli-15 TIDAK dipakai sebagai encoder utama: pengukuran
//      membuktikan ia butuh ~13 dtk/MB/iterasi pada data screenshot
//      (bukan ~3 dtk/MB seperti data acak) — 15 iterasi untuk 8 instance
//      ~300 detik, jauh di atas wall 60 detik. Lihat README.
// Semua keputusan dari konten/ukuran input — TIDAK PERNAH dari wall clock.

import { readFileSync, writeFileSync, mkdirSync, chmodSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng, encodePng } from './png.mjs';
import { candidateForms, screenCandidates, buildRawRows } from './squeeze.mjs';
import { deflateZlib } from './deflate.mjs';
import { libdeflateZlib, encodeFinal } from './wasm.mjs';
import { bandDescent } from './descent.mjs';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** Juri cepat untuk pencarian filter: ukuran zlib libdeflate level 6. */
function judgeL6(data) {
  try {
    return libdeflateZlib(data, 6).length;
  } catch (e) {
    // Bila WASM libdeflate gagal total, juri jatuh ke zlib-9 JS (node:zlib).
    return deflateSync(data, { level: 9 }).length;
  }
}

/** Proses satu instance: baca, pilih bentuk/filter, encode, verifikasi, tulis. */
export function processInstance(id) {
  const inPath = join(INPUT_DIR, id, 'image.png');
  const buf = readFileSync(inPath);
  const img = decodePng(buf);
  const { width, height, pixels } = img;

  // 1. Bentuk + screening filter (zlib-6), seperti v1/v2.
  const forms = candidateForms(pixels, width, height);
  const screened = screenCandidates(forms, pixels, width, height);
  const best = screened[0];
  const form = best.form;

  // 2. Pencarian filter per-band pada bentuk pemenang (juri L6).
  //    Baris mentah dibangun ulang dari bentuk (bukan dari stream
  //    terfilter) agar band bisa difilter ulang secara independen.
  let filtered = best.filtered;
  let filters = null;
  try {
    const rows = buildRawRows(form, pixels, width, height);
    const bpp = form.channels;
    const stride = rows[0].length;
    const startFilters = new Uint8Array(height);
    for (let y = 0; y < height; y++) startFilters[y] = best.filtered[y * (stride + 1)];
    const desc = bandDescent(rows, height, bpp, best.filtered, startFilters, judgeL6, 8, 2);
    if (desc.changed) {
      // 3. Verifikasi: juri L9 harus menyetujui hasil descent. (L6
      //    kadang menyesatkan — pada i008 practice ia menerima flip
      //    yang L12 tolak, +139 byte. L9 sepakat dengan L12 di 7/8
      //    instance; satu-satunya ketidaksepakatan merugikan 47 byte.)
      let keepDesc = false;
      try {
        const base9 = libdeflateZlib(best.filtered, 9).length;
        const desc9 = libdeflateZlib(desc.filtered, 9).length;
        keepDesc = desc9 < base9;
      } catch (e) {
        keepDesc = false; // Bila L9 tak tersedia, jangan ambil risiko.
      }
      if (keepDesc) {
        filtered = desc.filtered;
        filters = desc.filters;
      }
    }
  } catch (e) {
    // Descent gagal apa pun alasannya: pakai pemenang screening apa adanya.
    filtered = best.filtered;
    filters = null;
  }

  // 4. Encode final: libdeflate L12 (fallback zopfli-1, lalu JS).
  const final = encodeFinal(filtered, (d) => deflateZlib(d));
  const png = encodePng(width, height, pixels, {
    colourType: form.colourType,
    palette: form.palette,
    trns: form.trns,
    filteredData: filtered,
    deflateFn: () => final.bytes,
  });

  // Self-check: decode hasil, harus pixel-exact (termasuk RGB piksel α=0).
  const back = decodePng(png);
  if (back.width !== width || back.height !== height) {
    throw new Error(id + ': dimensi berubah setelah encode');
  }
  for (let i = 0; i < pixels.length; i++) {
    if (back.pixels[i] !== pixels[i]) {
      throw new Error(id + ': piksel berbeda di offset ' + i);
    }
  }

  // Tulis output (chmod 644 — aturan kit).
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  writeFileSync(outPath, png);
  chmodSync(outPath, 0o644);
  return { id, bytes: png.length, form: form.name, strategy: best.strategy.name, engine: final.engine, filters: filters ? 'band-descent' : best.strategy.name };
}

/** Daftar instance dari /input (atau dari argv bila diberikan). */
function listInstances() {
  const arg = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (arg.length > 0) return arg;
  if (!existsSync(INPUT_DIR)) return [];
  return readdirSync(INPUT_DIR).filter((d) => {
    try { return existsSync(join(INPUT_DIR, d, 'image.png')); } catch { return false; }
  }).sort();
}

function main() {
  const ids = listInstances();
  if (ids.length === 0) {
    console.error('tidak ada instance di /input');
    process.exit(1);
  }
  const results = [];
  for (const id of ids) {
    try {
      const r = processInstance(id);
      results.push(r);
      console.log(id + ' ' + r.bytes + 'B ' + r.form + '/' + r.strategy + ' [' + r.engine + (r.filters === 'band-descent' ? '+band' : '') + ']');
    } catch (e) {
      console.error(id + ' GAGAL: ' + e.message);
      // Fallback: salin input apa adanya (tetap valid, walau tidak terkompresi).
      try {
        const inPath = join(INPUT_DIR, id, 'image.png');
        const buf = readFileSync(inPath);
        const outDir = join(OUTPUT_DIR, id);
        mkdirSync(outDir, { recursive: true });
        const outPath = join(outDir, 'image.png');
        writeFileSync(outPath, buf);
        chmodSync(outPath, 0o644);
        console.log(id + ' fallback: salin input ' + buf.length + 'B');
      } catch (e2) {
        console.error(id + ' fallback juga gagal: ' + e2.message);
        process.exit(1);
      }
    }
  }
  const total = results.reduce((s, r) => s + r.bytes, 0);
  console.log('TOTAL ' + total + 'B untuk ' + results.length + ' instance');
}

main();

// Catatan ukur (28 Nov 2026, grade-local --driver process, kit fresh):
// practice 775.501 (8/8, passed), wall ~41 detik lokal, deterministik
// (L1 regrade reproduced byte for byte). Di bawah gate 790 ribu dan
// di bawah bar #50 dev 799.545 — dilaporkan apa adanya, tanpa klaim LAYAK.
