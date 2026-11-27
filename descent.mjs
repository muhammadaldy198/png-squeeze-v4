// descent.mjs — Pencarian filter per-band (coordinate descent).
//
// Latar: pada screenshot 1280x720, SATU filter tetap per gambar mengalahkan
// semua varian per-baris berbasis MSAD/entropi (diukur 28 Nov: minsum,
// entropy-cost, sticky-minsum, band-fixed-MSAD SEMUA kalah 1-19 KB dari
// fixed). Penyebabnya: MSAD/entropi tidak melihat LZ77 — ganti filter
// per baris memecah match antar-baris. Yang bekerja adalah pencarian
// dengan UMPAN BALIK deflate asli: ubah filter satu band (blok baris),
// ukur ulang SELURUH stream dengan encoder cepat, terima hanya bila
// ukuran mengecil. Ini "Cut Screening" / "Hysteresis Brute" ala judul
// papan atas — tapi di sini jurinya libdeflate L6 (cepat) dan hasil akhir
// diverifikasi dengan L9/L12 di main.ts.
//
// Algoritma: mulai dari filter pemenang screening (biasanya satu filter
// tetap). Bagi 720 baris jadi 8 band x 90 baris. Tiap pass, tiap band:
// coba keempat filter lain, ukur ukuran zlib-juri seluruh stream, pakai
// yang terkecil bila mengalahkan ukuran saat ini. Berhenti bila satu pass
// penuh tanpa perbaikan (maks 2 pass). Semua keputusan dari UKURAN BYTE,
// bukan jam — deterministik penuh.
//
// Optimasi: buffer terfilter dipertahankan; hanya band yang dicoba yang
// difilter ulang (filter baris y hanya bergantung pada baris mentah y dan
// y-1, jadi mengganti band tidak mengubah band lain). Juri disuntik
// pemanggil (data -> ukuran byte) agar modul ini tidak bergantung pada
// satu encoder.

import { filterRow } from './png.mjs';

/**
 * @param {Uint8Array[]} rows - baris mentah per bentuk (belum difilter)
 * @param {number} height - jumlah baris
 * @param {number} bpp - byte per piksel bentuk ini
 * @param {Uint8Array} startFiltered - stream terfilter awal (filter byte + data)
 * @param {Uint8Array} startFilters - filter per baris awal
 * @param {(data: Uint8Array) => number} judge - ukuran byte menurut juri cepat
 * @param {number} nbands - jumlah band (8)
 * @param {number} maxPasses - maks pass (2)
 * @returns {{ filtered: Buffer, filters: Uint8Array, changed: boolean, trials: number }}
 */
export function bandDescent(rows, height, bpp, startFiltered, startFilters, judge, nbands = 8, maxPasses = 2) {
  const stride = rows[0].length;
  const filtered = Buffer.from(startFiltered);
  const filters = Uint8Array.from(startFilters);
  const prev = new Uint8Array(stride);
  const tmp = new Uint8Array(stride);
  let trials = 0;
  let changed = false;

  function refilterBand(y0, y1, f) {
    for (let y = y0; y < y1; y++) {
      if (y > 0) prev.set(rows[y - 1]);
      else prev.fill(0);
      filterRow(f, rows[y], prev, tmp, bpp);
      filtered[y * (stride + 1)] = f;
      filtered.set(tmp, y * (stride + 1) + 1);
    }
  }

  let cur = judge(filtered);
  const per = Math.ceil(height / nbands);
  for (let pass = 0; pass < maxPasses; pass++) {
    let improved = 0;
    for (let b = 0; b < nbands; b++) {
      const y0 = b * per;
      const y1 = Math.min(height, (b + 1) * per);
      const curF = filters[y0];
      let bestF = curF;
      let bestS = cur;
      for (let f = 0; f <= 4; f++) {
        if (f === curF) continue;
        refilterBand(y0, y1, f);
        trials++;
        const s = judge(filtered);
        if (s < bestS) { bestS = s; bestF = f; }
      }
      refilterBand(y0, y1, bestF);
      for (let y = y0; y < y1; y++) filters[y] = bestF;
      if (bestF !== curF) changed = true;
      improved += cur - bestS;
      cur = bestS;
    }
    if (improved === 0) break;
  }
  return { filtered, filters, changed, trials };
}
