// wasm.mjs — Loader sinkron untuk dua WASM deflate yang di-vendor ke repo.
//
// (1) libdeflate.wasm — libdeflate 1.26 (Konvetto/libdeflate-wasm 1.0.0, MIT),
//     satu file .wasm standalone, tanpa glue Emscripten. Dipakai sebagai
//     encoder UTAMA (level 12) dan juri cepat (level 6/9) untuk pencarian
//     filter. API C yang dipakai: libdeflate_alloc_compressor,
//     libdeflate_zlib_compress(_bound), malloc/free, _initialize.
// (2) zopfli.wasm — google/zopfli (Apache-2.0) lewat binding @gfx/zopfli
//     1.0.15 (MIT): byte .wasm mentah diekstrak dari dist/libzopfli-wasm.json
//     paket npm. Diinstansiasi LANGSUNG (tanpa glue Emscripten): impor
//     modul "a" + memory/table disediakan sendiri, DYNAMICTOP_PTR disetel
//     seperti glue (10624 -> DYNAMIC_BASE 5253664), lalu __wasm_call_ctors.
//     Pemetaan ekspor hasil pembacaan glue: g=__wasm_call_ctors, h=_malloc,
//     i=_deallocate, j=_createZopfliJsOutput, k=_getBuffer, l=_getBufferSize,
//     m=_compress. Dipakai sebagai FALLBACK bila libdeflate gagal (zopfli-1),
//     karena pengukuran 28 Nov membuktikan zopfli-15 tidak muat di wall
//     60 detik untuk data screenshot (zopfli-5 saja 157 detik untuk 8
//     instance, dan kalah dari libdeflate L12 pada data rich) — lihat README.
// Semua instansiasi sinkron (WebAssembly.Module/Instance), deterministik,
// tanpa network, tanpa jam.
//
// Rantai fallback encoder akhir: libdeflate L12 -> zopfli-1 -> deflate JS
// (deflate.mjs, klon optimal-parsing v2) -> node:zlib level 9 (di png.mjs).

import { readFileSync } from 'node:fs';

function wasmFile(name) {
  return readFileSync(new URL('./' + name, import.meta.url));
}

// ---- libdeflate ----
let ld = null; // { exports, compressors: Map } atau null bila gagal
let ldFailed = false;

export function libdeflateAvailable() {
  if (ld) return true;
  if (ldFailed) return false;
  try {
    const bytes = wasmFile('libdeflate.wasm');
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
      env: { emscripten_notify_memory_growth: () => {} },
    });
    const w = inst.exports;
    w._initialize();
    ld = { w, compressors: new Map() };
    return true;
  } catch (e) {
    ldFailed = true;
    return false;
  }
}

/** Kompres zlib (RFC 1950) dengan libdeflate pada level 0..12. */
export function libdeflateZlib(data, level) {
  if (!libdeflateAvailable()) throw new Error('libdeflate tidak tersedia');
  const { w, compressors } = ld;
  let c = compressors.get(level);
  if (c === undefined) {
    c = w.libdeflate_alloc_compressor(level) >>> 0;
    if (!c) throw new Error('libdeflate: alloc compressor gagal');
    compressors.set(level, c);
  }
  const bound = w.libdeflate_zlib_compress_bound(c, data.length) >>> 0;
  const input = w.malloc(Math.max(data.length, 1)) >>> 0;
  const output = w.malloc(bound) >>> 0;
  try {
    new Uint8Array(w.memory.buffer, input, data.length).set(data);
    const size = w.libdeflate_zlib_compress(c, input, data.length, output, bound) >>> 0;
    if (size === 0) throw new Error('libdeflate: compress gagal');
    return Buffer.from(new Uint8Array(w.memory.buffer, output, size));
  } finally {
    w.free(input);
    w.free(output);
  }
}

// ---- zopfli (@gfx/zopfli 1.0.15, wasm mentah) ----
let zp = null; // { exports, memory } atau null bila gagal
let zpFailed = false;

export function zopfliAvailable() {
  if (zp) return true;
  if (zpFailed) return false;
  try {
    const bytes = wasmFile('zopfli.wasm');
    const memory = new WebAssembly.Memory({ initial: 256, maximum: 32768 }); // 16 MiB
    const table = new WebAssembly.Table({ initial: 8, maximum: 8, element: 'anyfunc' });
    let heap = new Uint8Array(memory.buffer);
    const refreshHeap = () => { if (heap.buffer !== memory.buffer) heap = new Uint8Array(memory.buffer); };
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
      a: {
        a: () => { throw new Error('zopfli _exit'); }, // _exit (tak terpanggil)
        b: () => 0, // _fd_write (verbose mati)
        c: () => 0, // _fd_seek
        d: (dest, src, num) => { refreshHeap(); heap.copyWithin(dest, src, src + num); return dest; }, // memcpy_big
        e: (size) => { // _emscripten_resize_heap
          refreshHeap();
          if (size <= heap.length) return 1;
          try { memory.grow((size - heap.length + 65535) >>> 16); heap = new Uint8Array(memory.buffer); return 1; }
          catch { return 0; }
        },
        f: () => 0, // _fd_close
        memory,
        table,
      },
    });
    const ex = inst.exports;
    // DYNAMICTOP_PTR=10624, DYNAMIC_BASE=5253664 (dari glue Emscripten paket).
    new Uint32Array(memory.buffer)[10624 >> 2] = 5253664;
    ex.g(); // __wasm_call_ctors
    zp = { ex, memory, get heap() { refreshHeap(); return heap; } };
    return true;
  } catch (e) {
    zpFailed = true;
    return false;
  }
}

/**
 * Kompres zlib dengan zopfli ASLI (format=1 zlib, blocksplitting aktif,
 * maks 15 blok). numiterations: 1 = ~2,5 dtk/MB, 5 = ~5 dtk/MB,
 * 15 = ~13 dtk/MB pada data screenshot (diukur 28 Nov) — karena itu
 * pemakaian normal di entry ini hanya iterasi 1 sebagai fallback.
 */
export function zopfliZlib(data, numiterations = 1) {
  if (!zopfliAvailable()) throw new Error('zopfli tidak tersedia');
  const { ex, memory } = zp;
  let heap = new Uint8Array(memory.buffer);
  const refresh = () => { if (heap.buffer !== memory.buffer) heap = new Uint8Array(memory.buffer); };
  const inPtr = ex.h(data.length);
  refresh();
  heap.set(data, inPtr);
  const out = ex.j(); // _createZopfliJsOutput
  ex.m(inPtr, data.length, out, 1, 0, 0, numiterations, 1, 15); // _compress
  refresh();
  const outPtr = ex.k(out); // _getBuffer
  const outSize = ex.l(out); // _getBufferSize
  const result = Buffer.from(heap.slice(outPtr, outPtr + outSize));
  ex.i(outPtr); // _deallocate
  ex.i(out);
  ex.i(inPtr);
  return result;
}

// ---- Rantai fallback encoder akhir (dipakai main.ts) ----

/**
 * Encode satu stream terfilter menjadi zlib: libdeflate L12 dulu; bila
 * WASM libdeflate gagal, zopfli-1; bila itu pun gagal, deflate JS v2
 * (disuntik pemanggil lewat fallbackJs). Mengembalikan { bytes, engine }.
 */
export function encodeFinal(data, fallbackJs) {
  try {
    return { bytes: libdeflateZlib(data, 12), engine: 'libdeflate-12' };
  } catch (e) { /* jatuh ke zopfli */ }
  try {
    return { bytes: zopfliZlib(data, 1), engine: 'zopfli-1' };
  } catch (e) { /* jatuh ke JS */ }
  return { bytes: fallbackJs(data), engine: 'js-deflate' };
}
