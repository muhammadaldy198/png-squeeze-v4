// squeeze.mjs — Analisis bentuk (palette/grey/RGB/RGBA/tRNS) + screening filter.
// Ditulis segar dari desain kit (scale.mjs) + dua tuas baru v2:
//  (1) urutan palette greedy nearest-neighbour (warna berdekatan -> indeks
//      berurutan, aliran indeks lebih halus);
//  (2) re-ranking kandidat teratas dengan encoder deflate ASLI (bukan hanya
//      zlib-6), karena peringkat zlib-6 tidak selalu sama dengan encoder final.

import { deflateSync } from 'node:zlib';
import { filterRow, filterScore } from './png.mjs';
import { deflateZlib } from './deflate.mjs';

/** Hitung warna-warna distinct + statistik alpha. */
export function analyzePixels(pixels, width, height) {
  const n = width * height;
  const colorCount = new Map(); // key RGBA 32-bit -> jumlah
  let allOpaque = true;
  let allGrey = true;
  let transparentColors = new Map(); // RGB (alpha=0) -> jumlah
  let opaqueColors = new Set();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = pixels[o], g = pixels[o + 1], b = pixels[o + 2], a = pixels[o + 3];
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    colorCount.set(key, (colorCount.get(key) || 0) + 1);
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (a === 0) {
      const rgb = (r << 16) | (g << 8) | b;
      transparentColors.set(rgb, (transparentColors.get(rgb) || 0) + 1);
    } else {
      opaqueColors.add((r << 16) | (g << 8) | b);
    }
  }
  return { colorCount, allOpaque, allGrey, transparentColors, opaqueColors, n };
}

/** Urutan palette: greedy nearest-neighbour dari warna terbanyak. */
export function orderPaletteNN(colors) {
  // colors: array {r, g, b, a, count}. Kembalikan array terurut.
  if (colors.length === 0) return [];
  const used = new Uint8Array(colors.length);
  const order = [];
  // Mulai dari warna terbanyak.
  let cur = 0;
  for (let i = 1; i < colors.length; i++) if (colors[i].count > colors[cur].count) cur = i;
  order.push(colors[cur]);
  used[cur] = 1;
  for (let k = 1; k < colors.length; k++) {
    const c = order[order.length - 1];
    let best = -1, bestD = Infinity;
    for (let i = 0; i < colors.length; i++) {
      if (used[i]) continue;
      const o = colors[i];
      const dr = c.r - o.r, dg = c.g - o.g, db = c.b - o.b;
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD || (d === bestD && o.count > (best >= 0 ? colors[best].count : -1))) {
        bestD = d; best = i;
      }
    }
    order.push(colors[best]);
    used[best] = 1;
  }
  return order;
}

/** Urutan palette: by count (descending), lalu luminance. */
export function orderPaletteCount(colors) {
  return colors.slice().sort((a, b) => (b.count - a.count) || (lum(a) - lum(b)));
}
export function orderPaletteLuminance(colors) {
  return colors.slice().sort((a, b) => lum(a) - lum(b));
}
function lum(c) { return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b; }

/**
 * Bangun kandidat bentuk dari analisis piksel.
 * Mengembalikan array bentuk: {name, colourType, palette?, trns?,
 *   toIndexed(pixels) -> Uint8Array indeks mentah (untuk palette/grey),
 *   channels}.
 * Untuk RGB/RGBA, toIndexed tidak dipakai (pakai pixels langsung).
 */
export function candidateForms(pixels, width, height) {
  const a = analyzePixels(pixels, width, height);
  const forms = [];
  const n = width * height;
  // Kumpulkan warna opaque distinct (untuk palette).
  const opaqueList = [];
  for (const [key, count] of a.colorCount) {
    const alpha = key & 0xFF;
    if (alpha === 255) {
      opaqueList.push({ r: (key >>> 24) & 0xFF, g: (key >>> 16) & 0xFF, b: (key >>> 8) & 0xFF, a: 255, count });
    }
  }
  // Palette (bila warna opaque <= 256). Alpha via tRNS bila ada piksel transparan.
  const hasTransparent = a.transparentColors.size > 0;
  const alphaVals = new Set();
  for (const [key] of a.colorCount) alphaVals.add(key & 0xFF);
  if (opaqueList.length <= 256 && opaqueList.length > 0) {
    // tRNS untuk palette: alpha per indeks palette. Bila ada warna dengan
    // alpha selain 0/255, palette tidak bisa (butuh RGBA).
    let paletteOk = true;
    for (const [key] of a.colorCount) {
      const al = key & 0xFF;
      if (al !== 0 && al !== 255) { paletteOk = false; break; }
    }
    if (paletteOk) {
      const orderings = [
        { name: 'count', fn: orderPaletteCount },
        { name: 'luminance', fn: orderPaletteLuminance },
        { name: 'nn', fn: orderPaletteNN },
      ];
      for (const ord of orderings) {
        const ordered = ord.fn(opaqueList);
        // tRNS: bila ada piksel alpha=0, beri satu indeks transparan di akhir
        // bila masih ada slot; bila warna transparan punya RGB unik, tambah.
        let palette = Buffer.alloc(ordered.length * 3);
        let trns = null;
        const indexOf = new Map();
        ordered.forEach((c, i) => {
          palette[i * 3] = c.r; palette[i * 3 + 1] = c.g; palette[i * 3 + 2] = c.b;
          indexOf.set((c.r << 16) | (c.g << 8) | c.b, i);
        });
        if (hasTransparent) {
          // Semua piksel alpha=0 dipetakan ke indeks transparan: pakai warna
          // transparan yang paling sering (RGB-nya) bila belum ada di palette.
          let tRgb = null, tCount = 0;
          for (const [rgb, cnt] of a.transparentColors) if (cnt > tCount) { tCount = cnt; tRgb = rgb; }
          let tIdx;
          if (indexOf.has(tRgb)) {
            tIdx = indexOf.get(tRgb);
          } else if (ordered.length < 256) {
            tIdx = ordered.length;
            const nb = Buffer.alloc((ordered.length + 1) * 3);
            palette.copy(nb, 0, 0, ordered.length * 3);
            nb[tIdx * 3] = (tRgb >> 16) & 0xFF; nb[tIdx * 3 + 1] = (tRgb >> 8) & 0xFF; nb[tIdx * 3 + 2] = tRgb & 0xFF;
            palette = nb;
          } else {
            continue; // Tidak ada slot transparan.
          }
          trns = Buffer.alloc(tIdx + 1).fill(255);
          trns[tIdx] = 0;
          forms.push({
            name: 'palette-' + ord.name, colourType: 3, palette, trns, channels: 1,
            toIndexed: (px) => {
              const idx = new Uint8Array(n);
              for (let i = 0; i < n; i++) {
                const o = i * 4;
                if (px[o + 3] === 0) { idx[i] = tIdx; continue; }
                const rgb = (px[o] << 16) | (px[o + 1] << 8) | px[o + 2];
                idx[i] = indexOf.has(rgb) ? indexOf.get(rgb) : tIdx;
              }
              return idx;
            },
          });
        } else {
          forms.push({
            name: 'palette-' + ord.name, colourType: 3, palette, trns: null, channels: 1,
            toIndexed: (px) => {
              const idx = new Uint8Array(n);
              for (let i = 0; i < n; i++) {
                const o = i * 4;
                const rgb = (px[o] << 16) | (px[o + 1] << 8) | px[o + 2];
                idx[i] = indexOf.get(rgb) ?? 0;
              }
              return idx;
            },
          });
        }
      }
    }
  }
  // Grey (type 0): semua R==G==B dan opaque, atau satu warna transparan (tRNS key).
  if (a.allGrey) {
    if (a.allOpaque) {
      forms.push({ name: 'grey', colourType: 0, palette: null, trns: null, channels: 1, toIndexed: (px) => {
        const g = new Uint8Array(n);
        for (let i = 0; i < n; i++) g[i] = px[i * 4];
        return g;
      }});
    } else if (a.transparentColors.size === 1) {
      // tRNS key: satu nilai grey transparan.
      const tGrey = [...a.transparentColors.keys()][0] >> 16; // R==G==B
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE(tGrey & 0xFF, 0);
      forms.push({ name: 'grey-trns', colourType: 0, palette: null, trns, channels: 1, toIndexed: (px) => {
        const g = new Uint8Array(n);
        for (let i = 0; i < n; i++) g[i] = px[i * 4];
        return g;
      }});
    }
  }
  // Grey+Alpha (type 4): semua R==G==B.
  if (a.allGrey) {
    forms.push({ name: 'grey-alpha', colourType: 4, palette: null, trns: null, channels: 2, toIndexed: null });
  }
  // RGB (type 2): semua opaque.
  if (a.allOpaque) {
    forms.push({ name: 'rgb', colourType: 2, palette: null, trns: null, channels: 3, toIndexed: null });
  }
  // RGBA (type 6): selalu bisa.
  forms.push({ name: 'rgba', colourType: 6, palette: null, trns: null, channels: 4, toIndexed: null });
  return forms;
}

// ---- Screening filter ----

/** Bangun baris mentah (belum difilter) untuk satu bentuk. */
export function buildRawRows(form, pixels, width, height) {
  const channels = form.channels;
  const stride = width * channels;
  const rows = [];
  if (form.colourType === 3 || form.colourType === 0) {
    const idx = form.toIndexed(pixels);
    for (let y = 0; y < height; y++) rows.push(idx.subarray(y * width, (y + 1) * width));
  } else if (form.colourType === 4) {
    for (let y = 0; y < height; y++) {
      const row = new Uint8Array(stride);
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        row[x * 2] = pixels[s]; row[x * 2 + 1] = pixels[s + 3];
      }
      rows.push(row);
    }
  } else if (form.colourType === 2) {
    for (let y = 0; y < height; y++) {
      const row = new Uint8Array(stride);
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        row[x * 3] = pixels[s]; row[x * 3 + 1] = pixels[s + 1]; row[x * 3 + 2] = pixels[s + 2];
      }
      rows.push(row);
    }
  } else {
    for (let y = 0; y < height; y++) {
      rows.push(pixels.subarray(y * width * 4, (y + 1) * width * 4));
    }
  }
  return rows;
}

/** Filter seluruh gambar dengan strategi tertentu. */
export function filterImage(rows, width, height, bpp, strategy) {
  const stride = rows[0].length;
  const filtered = new Uint8Array((stride + 1) * height);
  const prev = new Uint8Array(stride);
  const tmp = new Uint8Array(stride);
  const filters = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    let f;
    if (strategy.type === 'fixed') {
      f = strategy.filter;
    } else if (strategy.type === 'minsum') {
      let best = 0, bestScore = Infinity;
      for (let cand = 0; cand <= 4; cand++) {
        filterRow(cand, rows[y], prev, tmp, bpp);
        const sc = filterScore(tmp);
        if (sc < bestScore) { bestScore = sc; best = cand; }
      }
      f = best;
    } else if (strategy.type === 'brute') {
      let best = 0, bestSize = Infinity;
      for (let cand = 0; cand <= 4; cand++) {
        filterRow(cand, rows[y], prev, tmp, bpp);
        const sz = deflateSync(tmp, { level: 4 }).length;
        if (sz < bestSize) { bestSize = sz; best = cand; }
      }
      f = best;
    } else {
      f = 0;
    }
    filters[y] = f;
    filterRow(f, rows[y], prev, tmp, bpp);
    filtered[y * (stride + 1)] = f;
    filtered.set(tmp, y * (stride + 1) + 1);
    prev.set(rows[y]);
  }
  return { filtered, filters };
}

/** Ukuran zlib level 6 (proxy cepat, seperti kit). */
export function zlib6Size(data) {
  return deflateSync(data, { level: 6 }).length;
}

const STRATEGIES = [
  { type: 'fixed', filter: 0, name: 'fixed0' },
  { type: 'fixed', filter: 1, name: 'fixed1' },
  { type: 'fixed', filter: 2, name: 'fixed2' },
  { type: 'fixed', filter: 3, name: 'fixed3' },
  { type: 'fixed', filter: 4, name: 'fixed4' },
  { type: 'minsum', name: 'minsum' },
  // 'brute' (per-baris zlib-4) DIHAPUS: terlalu lambat (screen i004 ~7 detik)
  // dan keuntungannya kecil; minsum sudah menangkap sebagian besar.
];

/**
 * Screening: untuk tiap bentuk x strategi, hitung skor zlib-6 (+ overhead
 * PLTE/tRNS). Kembalikan kandidat terurut (terbaik dulu).
 * Bentuk palette/grey (1 channel) memakai semua strategi; RGB/RGBA juga.
 */
export function screenCandidates(forms, pixels, width, height) {
  const results = [];
  for (const form of forms) {
    const rows = buildRawRows(form, pixels, width, height);
    const bpp = form.channels;
    const overhead = (form.palette ? form.palette.length : 0) + (form.trns ? form.trns.length : 0);
    for (const st of STRATEGIES) {
      const { filtered } = filterImage(rows, width, height, bpp, st);
      const z6 = zlib6Size(filtered);
      results.push({
        form, strategy: st, filtered, score: z6 + overhead, z6, overhead,
      });
    }
  }
  results.sort((a, b) => a.score - b.score);
  return results;
}

/**
 * Re-ranking: kandidat teratas (topK) diukur ulang dengan encoder deflate
 * ASLI versi cepat (boundary-DP saja, 1 iterasi, rantai 64) — peringkat ini
 * yang dipakai. Cepat (~0.1-0.3 detik/kandidat) dan berkorelasi baik dengan
 * encoder penuh.
 * Mengembalikan kandidat terbaik menurut encoder asli.
 */
export function rerankTop(candidates, topK = 2) {
  const top = candidates.slice(0, topK);
  let best = null;
  for (const c of top) {
    let realBytes;
    try {
      realBytes = deflateZlib(c.filtered, 1, 64, 0).length;
    } catch (e) {
      realBytes = Infinity;
    }
    const total = realBytes + c.overhead;
    if (!best || total < best.total) best = { ...c, realBytes, total };
  }
  return best;
}
