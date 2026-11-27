// png.mjs — Codec PNG minimal (baca + tulis), ditulis segar dari spesifikasi.
// Mendukung: bit depth 8, colour type 0/2/3/4/6, chunk PLTE/tRNS/IDAT/IEND.
// Decode: kembalikan {width, height, colourType, bitDepth, palette, trns,
//   pixels} — pixels = Uint8Array RGBA (lebar*tinggi*4), piksel α=0
// dipertahankan apa adanya (RGB-nya tidak dibuang).
// Encode: tulis PNG dari pixels RGBA + bentuk target (lihat squeeze.mjs).

import { inflateSync, deflateSync } from 'node:zlib';
import { deflateZlib } from './deflate.mjs';

/** CRC-32 (polinomial 0xEDB88320), tabel dihitung sekali. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf, start = 0, end = buf.length) {
  let c = 0xFFFFFFFF;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Baca PNG (bit depth 8). Mengembalikan objek gambar. */
export function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47) {
    throw new Error('bukan PNG (signature salah)');
  }
  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colourType = 6, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error('chunk PNG terpotong: ' + type);
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
      if (bitDepth !== 8) throw new Error('bit depth bukan 8: ' + bitDepth);
      if (interlace !== 0) throw new Error('interlaced tidak didukung');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }
  if (width === 0 || height === 0) throw new Error('IHDR tidak ditemukan');
  const idatBuf = Buffer.concat(idat);
  const raw = inflateSync(idatBuf);
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const bpp = channels; // Bit depth 8 → byte per piksel = channels.
  const stride = width * bpp;
  if (raw.length < (stride + 1) * height) throw new Error('IDAT terlalu pendek');
  // Unfilter per baris.
  const pixels = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = new Uint8Array(stride);
    unfilterRow(f, row, prev, out, bpp);
    // Konversi ke RGBA.
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 6) {
        pixels[o] = out[x * 4]; pixels[o + 1] = out[x * 4 + 1];
        pixels[o + 2] = out[x * 4 + 2]; pixels[o + 3] = out[x * 4 + 3];
      } else if (colourType === 2) {
        pixels[o] = out[x * 3]; pixels[o + 1] = out[x * 3 + 1];
        pixels[o + 2] = out[x * 3 + 2]; pixels[o + 3] = 255;
      } else if (colourType === 0) {
        const g = out[x];
        pixels[o] = g; pixels[o + 1] = g; pixels[o + 2] = g;
        pixels[o + 3] = trns && trns.length >= 2 && g === trns.readUInt16BE(0) ? 0 : 255;
      } else if (colourType === 4) {
        const g = out[x * 2];
        pixels[o] = g; pixels[o + 1] = g; pixels[o + 2] = g; pixels[o + 3] = out[x * 2 + 1];
      } else if (colourType === 3) {
        const idx = out[x];
        if (!palette || idx * 3 + 2 >= palette.length) throw new Error('indeks palette di luar jangkauan');
        pixels[o] = palette[idx * 3]; pixels[o + 1] = palette[idx * 3 + 1]; pixels[o + 2] = palette[idx * 3 + 2];
        pixels[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
    prev = out;
  }
  return { width, height, colourType, bitDepth, palette: palette ? Buffer.from(palette) : null, trns: trns ? Buffer.from(trns) : null, pixels };
}

/** Unfilter satu baris (filter 0..4) — tulis ke out. */
export function unfilterRow(f, row, prev, out, bpp) {
  const n = row.length;
  if (f === 0) {
    out.set(row);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + a) & 0xFF;
    }
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] + prev[i]) & 0xFF;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      out[i] = (row[i] + ((a + prev[i]) >> 1)) & 0xFF;
    }
  } else if (f === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      out[i] = (row[i] + paeth(a, b, c)) & 0xFF;
    }
  } else {
    throw new Error('filter tidak dikenal: ' + f);
  }
}

/** Prediktor Paeth. */
export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// ---- Filter + encode ----

/** Filter satu baris (filter 0..4) — tulis ke out (panjang = stride). */
export function filterRow(f, row, prev, out, bpp) {
  const n = row.length;
  if (f === 0) {
    out.set(row);
  } else if (f === 1) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - a) & 0xFF;
    }
  } else if (f === 2) {
    for (let i = 0; i < n; i++) out[i] = (row[i] - prev[i]) & 0xFF;
  } else if (f === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      out[i] = (row[i] - ((a + prev[i]) >> 1)) & 0xFF;
    }
  } else if (f === 4) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      out[i] = (row[i] - paeth(a, b, c)) & 0xFF;
    }
  } else {
    throw new Error('filter tidak dikenal: ' + f);
  }
}

/** Skor "sum of absolute signed differences" satu baris terfilter (heuristik). */
export function filterScore(filtered) {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Tulis satu chunk PNG ke array byte. */
function writeChunk(out, type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  out.push(len);
  const tb = Buffer.from(type, 'ascii');
  out.push(tb);
  out.push(data);
  const crcBuf = Buffer.concat([tb, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcBuf), 0);
  out.push(crc);
}

/**
 * Encode gambar ke PNG (bit depth 8).
 * opts: {colourType, palette (Buffer RGB, untuk type 3), trns (Buffer),
 *   filteredData (Uint8Array, sudah difilter + siap deflate) — bila ada,
 *   pakai itu; bila tidak, filter per baris dengan filters (array per baris)
 *   lalu deflate dengan deflateZlib.}
 * pixels: Uint8Array RGBA.
 * Mengembalikan Buffer PNG lengkap.
 */
export function encodePng(width, height, pixels, opts) {
  const colourType = opts.colourType;
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const bpp = channels;
  const stride = width * bpp;
  // Bangun data mentah per bentuk (sebelum filter).
  const rawRows = [];
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(stride);
    if (colourType === 6) {
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        row[x * 4] = pixels[s]; row[x * 4 + 1] = pixels[s + 1];
        row[x * 4 + 2] = pixels[s + 2]; row[x * 4 + 3] = pixels[s + 3];
      }
    } else if (colourType === 2) {
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        row[x * 3] = pixels[s]; row[x * 3 + 1] = pixels[s + 1]; row[x * 3 + 2] = pixels[s + 2];
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++) row[x] = pixels[(y * width + x) * 4];
    } else if (colourType === 4) {
      for (let x = 0; x < width; x++) {
        const s = (y * width + x) * 4;
        row[x * 2] = pixels[s]; row[x * 2 + 1] = pixels[s + 3];
      }
    } else if (colourType === 3) {
      // pixels sudah berupa indeks (disimpan di channel R oleh pemanggil).
      for (let x = 0; x < width; x++) row[x] = pixels[(y * width + x) * 4];
    }
    rawRows.push(row);
  }
  // Filter.
  let filtered;
  if (opts.filteredData) {
    filtered = opts.filteredData;
  } else {
    filtered = new Uint8Array((stride + 1) * height);
    const prev = new Uint8Array(stride);
    const tmp = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
      const f = opts.filters ? opts.filters[y] : 0;
      filterRow(f, rawRows[y], prev, tmp, bpp);
      filtered[y * (stride + 1)] = f;
      filtered.set(tmp, y * (stride + 1) + 1);
      prev.set(rawRows[y]);
    }
  }
  // Deflate (encoder sendiri; fallback zlib level 9 bila gagal).
  // v4: pemanggil boleh menyuntik encoder lain (libdeflate L12 / zopfli)
  // lewat opts.deflateFn(data) -> Uint8Array/Buffer.
  let zlibData;
  const deflateFn = opts.deflateFn ?? deflateZlib;
  try {
    zlibData = Buffer.from(deflateFn(filtered));
  } catch (e) {
    zlibData = deflateSync(filtered, { level: 9 });
  }
  // Rakit PNG.
  const out = [];
  out.push(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  writeChunk(out, 'IHDR', ihdr);
  if (opts.palette) writeChunk(out, 'PLTE', opts.palette);
  if (opts.trns) writeChunk(out, 'tRNS', opts.trns);
  writeChunk(out, 'IDAT', zlibData);
  writeChunk(out, 'IEND', Buffer.alloc(0));
  return Buffer.concat(out);
}
