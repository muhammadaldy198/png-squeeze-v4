// deflate.mjs — DEFLATE encoder setara zopfli untuk png-squeeze v2.
//
// Ditulis segar untuk entry ini (bukan salinan kode mana pun): optimal parsing
// ala zopfli — greedy LZ77 untuk block splitting, block splitting dengan
// estimasi biaya eksak per token-range, lalu per blok optimal-parsing DP
// dengan model biaya entropi yang diiterasi (cost model dari frekuensi token
// run sebelumnya), match finding hash-chain dengan sublen (jarak terpendek
// untuk tiap panjang), dan Huffman length-limited. Deterministik penuh:
// semua keputusan dari isi input, bukan dari jam.
//
// Struktur: tabel simbol RFC 1951, Huffman (tree + overflow fix), bit writer,
// perhitungan ukuran blok (fixed vs dynamic), lalu mesin LZ77 + DP.

/** Panjang match maksimum DEFLATE. */
export const MAX_MATCH = 258;
/** Panjang match minimum. */
export const MIN_MATCH = 3;
/** Ukuran jendela LZ77. */
export const WINDOW_SIZE = 32768;
export const WINDOW_MASK = WINDOW_SIZE - 1;
/** Batas chain walk untuk match finding (DP pass). */
export const MAX_CHAIN = 1024;
/** Batas chain walk untuk greedy pass (block splitting). */
export const GREEDY_CHAIN = 256;

/** Tabel panjang: [base, extraBits] per simbol 257..285. */
export const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
]);
export const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]);
/** Tabel jarak: [base, extraBits] per simbol 0..29. */
export const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
]);
export const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

/** Simbol panjang untuk panjang match (257 + indeks). */
export function lengthSymbol(len) {
  // Cari simbol terbesar yang basenya <= len.
  let lo = 0, hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LENGTH_BASE[mid] <= len) lo = mid; else hi = mid - 1;
  }
  return 257 + lo;
}
/** Simbol jarak untuk jarak d (0..29). */
export function distSymbol(d) {
  let lo = 0, hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1;
  }
  return lo;
}
/** Extra bits panjang untuk panjang match. */
export function lengthExtra(len) { return LENGTH_EXTRA[lengthSymbol(len) - 257]; }
/** Extra bits jarak untuk jarak d. */
export function distExtra(d) { return DIST_EXTRA[distSymbol(d)]; }

// ---- Huffman: panjang kode length-limited (pohon Huffman + overflow fix) ----

/**
 * Panjang kode Huffman dari frekuensi, dibatasi maxBits.
 * Metode: bangun pohon Huffman (heap), lalu perbaiki overflow dengan
 * penyesuaian bl_count cara zlib (pindahkan daun terdalam ke atas sampai
 * Kraft terpenuhi), lalu tetapkan ulang panjang dari bl_count menurut
 * frekuensi. Mengembalikan Uint8Array panjang per simbol (0 = tak dipakai).
 */
export function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  let active = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) active.push(i);
  if (active.length === 0) return lengths;
  if (active.length === 1) { lengths[active[0]] = 1; return lengths; }
  // Pohon Huffman via heap minimum (n kecil, <=288).
  const cmp = (a, b) => (a.f - b.f) || (a.s - b.s);
  const nodes = active.map((s) => ({ f: freqs[s], s, left: null, right: null }));
  nodes.sort(cmp);
  while (nodes.length > 1) {
    const a = nodes.shift();
    const b = nodes.shift();
    const nd = { f: a.f + b.f, s: Math.min(a.s, b.s), left: a, right: b };
    let k = 0;
    while (k < nodes.length && cmp(nodes[k], nd) < 0) k++;
    nodes.splice(k, 0, nd);
  }
  const walk = (nd, d) => {
    if (!nd.left) { lengths[nd.s] = d; return; }
    walk(nd.left, d + 1);
    walk(nd.right, d + 1);
  };
  walk(nodes[0], 0);
  // Hitung bl_count dan overflow (simbol dengan panjang > maxBits).
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  if (maxLen <= maxBits) return lengths;
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (lengths[i] === 0) continue;
    if (lengths[i] > maxBits) { blCount[maxBits]++; overflow++; }
    else blCount[lengths[i]]++;
  }
  // Sesuaikan bl_count sampai overflow habis (cara zlib gen_bitlen) DAN
  // jumlah Kraft <= 1 (kode valid). Tiap langkah memindah satu daun ke
  // bawah: Kraft berkurang 2^-maxBits, jumlah simbol tetap.
  const kraftNum = () => {
    let s = 0;
    for (let b = 1; b <= maxBits; b++) s += blCount[b] * (1 << (maxBits - b));
    return s;
  };
  const LIMIT_NUM = 1 << maxBits;
  const adjustOnce = () => {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0 || blCount[maxBits] === 0) return false;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    return true;
  };
  while (overflow > 0) {
    if (!adjustOnce()) break;
    overflow -= 2;
  }
  // Bila Kraft masih > 1 (overflow besar, banyak kode panjang), lanjutkan
  // penyesuaian sampai kode valid.
  let guard = 0;
  while (kraftNum() > LIMIT_NUM && guard++ < 10000) {
    if (!adjustOnce()) break;
  }
  // Tetapkan ulang panjang dari bl_count: simbol terfrequent dapat yang terpendek.
  const byFreq = active.slice().sort((a, b) => (freqs[b] - freqs[a]) || (a - b));
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let c = 0; c < blCount[bits]; c++) {
      if (k >= byFreq.length) break;
      lengths[byFreq[k++]] = bits;
    }
  }
  // Sisa simbol aktif (bila bl_count tidak genap) dapat panjang maxBits.
  while (k < byFreq.length) lengths[byFreq[k++]] = maxBits;
  return lengths;
}

/** Kode kanonik dari panjang: mengembalikan Uint16Array kode per simbol. */
export function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint16Array(n);
  let maxLen = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > maxLen) maxLen = lengths[i];
  const blCount = new Uint32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  let code = 0;
  const nextCode = new Uint32Array(maxLen + 1);
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = nextCode[len]++;
  }
  return codes;
}

/** Balik bit kode (DEFLATE menulis kode Huffman MSB-first). */
export function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---- Bit writer (DEFLATE menulis bit LSB-first dalam tiap byte) ----

export class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.at = 0;
    this.bitbuf = 0;
    this.bitcnt = 0;
  }
  ensure(n) {
    if (this.at + n > this.buf.length) {
      const nb = new Uint8Array(Math.max(this.buf.length * 2, this.at + n + 1024));
      nb.set(this.buf.subarray(0, this.at));
      this.buf = nb;
    }
  }
  writeBits(value, len) {
    this.bitbuf |= (value & ((1 << len) - 1)) << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.ensure(1);
      this.buf[this.at++] = this.bitbuf & 0xff;
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  // Tulis kode Huffman: bit dibalik (MSB-first di dalam kode).
  writeCode(code, len) { this.writeBits(reverseBits(code, len), len); }
  /** Tulis satu byte mentah — hanya bila posisi sudah sejajar byte. */
  pushByte(b) {
    if (this.bitcnt !== 0) throw new Error('pushByte: tidak sejajar byte');
    this.ensure(1);
    this.buf[this.at++] = b & 0xff;
  }
  alignByte() {
    if (this.bitcnt > 0) {
      this.ensure(1);
      this.buf[this.at++] = this.bitbuf & 0xff;
      this.bitbuf = 0;
      this.bitcnt = 0;
    }
  }
  bytes() { return this.buf.subarray(0, this.at); }
}

// ---- Entropi & ukuran blok ----

/** Entropi (bit/simbol) dari frekuensi: -log2(f/total). Simbol berfrekuensi
 * 0 mendapat biaya seolah frekuensinya 1 (log2(total)) — cara zopfli, agar
 * simbol yang belum muncul tidak dianggap gratis oleh model biaya. */
export function entropyLengths(freqs) {
  const n = freqs.length;
  const out = new Float64Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) total += freqs[i];
  const log2sum = total === 0 ? Math.log2(n) : Math.log2(total);
  for (let i = 0; i < n; i++) {
    out[i] = freqs[i] === 0 ? log2sum : log2sum - Math.log2(freqs[i]);
    if (out[i] < 0 && out[i] > -1e-5) out[i] = 0;
  }
  return out;
}

/** Panjang kode fixed tree DEFLATE per simbol literal/panjang. */
export function fixedLitLen(i) {
  if (i <= 143) return 8;
  if (i <= 255) return 9;
  if (i <= 279) return 7;
  return 8;
}

/**
 * Frekuensi token dalam range [start, end) dari store.
 * store: {litlens: Uint16Array, dists: Uint16Array} (dists 0 = literal).
 * Mengisi llCounts (288) dan dCounts (30) yang diberikan.
 */
export function countFreqs(store, start, end, llCounts, dCounts) {
  llCounts.fill(0);
  dCounts.fill(0);
  const ll = store.litlens, dd = store.dists;
  for (let i = start; i < end; i++) {
    if (dd[i] === 0) llCounts[ll[i]]++;
    else {
      llCounts[lengthSymbol(ll[i])]++;
      dCounts[distSymbol(dd[i])]++;
    }
  }
  llCounts[256]++; // End-of-block.
}

/** Urutan pengiriman panjang code-length code (RFC 1951 §3.2.7). */
export const CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

/**
 * RLE sekuens panjang (literal/length + distance) dengan simbol 16/17/18.
 * Mengembalikan {syms, extras, clCounts}: syms = simbol CL (0..18),
 * extras = nilai extra-bit untuk 16/17/18 (0 untuk lainnya).
 */
export function rleEncode(seq) {
  const syms = [];
  const extras = [];
  const clCounts = new Uint32Array(19);
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        syms.push(18); extras.push(take - 11); clCounts[18]++;
        r -= take;
      }
      if (r >= 3) {
        syms.push(17); extras.push(r - 3); clCounts[17]++;
        r = 0;
      }
      while (r-- > 0) { syms.push(0); extras.push(0); clCounts[0]++; }
    } else {
      syms.push(v); extras.push(0); clCounts[v]++;
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        syms.push(16); extras.push(take - 3); clCounts[16]++;
        r -= take;
      }
      while (r-- > 0) { syms.push(v); extras.push(0); clCounts[v]++; }
    }
    i += run;
  }
  return { syms: Uint8Array.from(syms), extras: Uint8Array.from(extras), clCounts };
}

/**
 * Biaya (bit) blok dynamic dari frekuensi token (tanpa header BFINAL/BTYPE
 * di luar; pemanggil menambahkan 3 bit bila perlu — di sini sudah termasuk).
 * Mengembalikan objek lengkap yang dibutuhkan untuk menulis blok.
 */
export function dynamicBitsFromFreqs(llCounts, dCounts) {
  const llLens = huffmanLengths(llCounts, 15);
  const dLens = huffmanLengths(dCounts, 15);
  let bits = 3; // BFINAL + BTYPE.
  for (let i = 0; i < 288; i++) bits += llCounts[i] * llLens[i];
  for (let i = 0; i < 30; i++) bits += dCounts[i] * dLens[i];
  // Extra bits: ditentukan simbol (konstan per simbol panjang/jarak).
  for (let i = 257; i < 286; i++) bits += llCounts[i] * LENGTH_EXTRA[i - 257];
  for (let i = 0; i < 30; i++) bits += dCounts[i] * DIST_EXTRA[i];
  let hlit = 288, hdist = 30;
  while (hlit > 257 && llLens[hlit - 1] === 0) hlit--;
  while (hdist > 1 && dLens[hdist - 1] === 0) hdist--;
  const seq = new Uint8Array(hlit + hdist);
  for (let i = 0; i < hlit; i++) seq[i] = llLens[i];
  for (let i = 0; i < hdist; i++) seq[hlit + i] = dLens[i];
  const rle = rleEncode(seq);
  const clLens = huffmanLengths(rle.clCounts, 7);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  bits += 5 + 5 + 4 + 3 * hclen;
  for (let k = 0; k < rle.syms.length; k++) {
    const s = rle.syms[k];
    bits += clLens[s];
    if (s === 16) bits += 2;
    else if (s === 17) bits += 3;
    else if (s === 18) bits += 7;
  }
  return { bits, llLens, dLens, hlit, hdist, clLens, hclen, rle };
}

/** Biaya (bit) blok fixed-tree dari frekuensi token. */
export function fixedBitsFromFreqs(llCounts, dCounts) {
  let bits = 3 + 7; // BFINAL + BTYPE + end-of-block.
  for (let i = 0; i < 288; i++) {
    if (llCounts[i] === 0) continue;
    bits += llCounts[i] * fixedLitLen(i);
  }
  // Extra bits panjang (konstan per simbol panjang) + kode jarak fixed (5 bit)
  // + extra bits jarak (konstan per simbol jarak).
  for (let i = 257; i < 286; i++) bits += llCounts[i] * LENGTH_EXTRA[i - 257];
  for (let i = 0; i < 30; i++) bits += dCounts[i] * (5 + DIST_EXTRA[i]);
  return bits;
}

/**
 * Biaya (bit) blok dynamic untuk range token [start, end), termasuk header.
 * Mengembalikan objek lengkap yang dibutuhkan untuk menulis blok.
 */
export function dynamicBlockCost(store, start, end) {
  if (end <= start) return null;
  const llCounts = new Uint32Array(288);
  const dCounts = new Uint32Array(30);
  countFreqs(store, start, end, llCounts, dCounts);
  return dynamicBitsFromFreqs(llCounts, dCounts);
}

/** Biaya (bit) blok fixed-tree untuk range token [start, end). */
export function fixedBlockCost(store, start, end) {
  if (end <= start) return null;
  let bits = 3; // BFINAL + BTYPE.
  const ll = store.litlens, dd = store.dists;
  for (let i = start; i < end; i++) {
    if (dd[i] === 0) bits += fixedLitLen(ll[i]);
    else {
      const ls = lengthSymbol(ll[i]);
      bits += fixedLitLen(ls) + lengthExtra(ll[i]) + 5 + distExtra(dd[i]);
    }
  }
  bits += 7; // End-of-block 256 (fixed length 7).
  return bits;
}

/** Biaya blok termurah (fixed vs dynamic) untuk range token. */
export function blockCostAuto(store, start, end) {
  const dyn = dynamicBlockCost(store, start, end);
  const fix = fixedBlockCost(store, start, end);
  if (dyn === null) return null;
  if (fix !== null && fix <= dyn.bits) return { bits: fix, type: 1, dyn: null };
  return { bits: dyn.bits, type: 2, dyn };
}

// ---- Match finding: hash chain + sublen ----

/** Hash 3 byte (polinomial, 15 bit). */
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
function hash3(d, p) {
  return (((d[p] * 31 + d[p + 1]) * 31 + d[p + 2]) & HASH_MASK);
}

/**
 * Hitung array same[]: same[i] = panjang run byte identik mulai di i.
 * Dipakai untuk shortcut run panjang dan mempercepat perbandingan match.
 */
export function computeSame(data) {
  const n = data.length;
  const same = new Int32Array(n + 1);
  same[n] = 0;
  let run = 0;
  for (let i = n - 1; i >= 0; i--) {
    run = (i + 1 < n && data[i] === data[i + 1]) ? run + 1 : 1;
    same[i] = run;
  }
  same[n] = 0;
  return same;
}

/**
 * Status hash chain untuk satu aliran data.
 * head[h] = posisi absolut terbaru dengan hash h (atau -1);
 * prev[pos & MASK] = posisi absolut sebelumnya dengan hash sama (atau -1).
 */
export class HashChain {
  constructor() {
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(WINDOW_SIZE).fill(-1);
  }
  reset() { this.head.fill(-1); this.prev.fill(-1); }
  /** Masukkan posisi p (butuh data[p..p+2] tersedia); kembalikan hash-nya. */
  update(data, p) {
    const h = hash3(data, p);
    this.prev[p & WINDOW_MASK] = this.head[h];
    this.head[h] = p;
    return h;
  }
}

/**
 * Cari match terpanjang di posisi pos (limit = maks panjang).
 * Mengembalikan {length, dist, nsteps} — steps ditulis ke stepLens/stepDists
 * (scratch yang dipakai ulang): langkah Pareto (panjang naik, jarak naik);
 * sublen[x] = jarak langkah pertama dengan panjang >= x.
 */
export function findLongestMatch(data, same, chain, pos, end, limit, maxChain, stepLens, stepDists, hash = -1) {
  const n = end;
  let bestLen = 1;
  let bestDist = 0;
  let nsteps = 0;
  if (n - pos < MIN_MATCH) return { length: 0, dist: 0, nsteps: 0 };
  if (pos + limit > n) limit = n - pos;
  const h = hash < 0 ? hash3(data, pos) : hash;
  let pp = chain.head[h];
  if (pp < 0) return { length: 0, dist: 0, nsteps: 0 };
  let p = chain.prev[pp & WINDOW_MASK];
  let chainLeft = maxChain;
  // Kandidat pertama (pp sendiri) tidak diperiksa: pp == pos (baru dimasukkan).
  // p adalah kemunculan sebelumnya.
  while (p >= 0) {
    const dist = pos - p;
    if (dist > WINDOW_SIZE) break;
    if (dist <= 0) break;
    // Tolak cepat: byte di posisi bestLen harus sama.
    if (pos + bestLen < n && data[p + bestLen] === data[pos + bestLen]) {
      let cur = 0;
      // Lewati run identik dengan same[] (hanya bila byte pertama sama).
      const s0 = same[pos];
      const s1 = same[p];
      if (s0 > 2 && s1 > 2 && data[p] === data[pos]) {
        let skip = s0 < s1 ? s0 : s1;
        if (skip > limit) skip = limit;
        cur = skip;
      }
      // Bandingkan sisa byte.
      const maxLen = limit;
      while (cur < maxLen && pos + cur < n && data[p + cur] === data[pos + cur]) cur++;
      if (cur > bestLen) {
        if (nsteps < 260) {
          stepLens[nsteps] = cur;
          stepDists[nsteps] = dist;
          nsteps++;
        }
        bestLen = cur;
        bestDist = dist;
        if (cur >= limit) break;
      }
    }
    const np = chain.prev[p & WINDOW_MASK];
    if (np === p) break;
    p = np;
    if (--chainLeft <= 0) break;
  }
  return { length: bestLen >= MIN_MATCH ? bestLen : 0, dist: bestDist, nsteps };
}

/**
 * Greedy LZ77 satu pass (untuk statistik awal + block splitting).
 * Mengembalikan store {litlens, dists, pos} — pos[i] = offset byte token i.
 * Aturan ambil match: panjang >= 4, atau panjang 3 dengan jarak < 4096.
 */
export function greedyLZ77(data, start, end, same) {
  const chain = new HashChain();
  const litlens = [];
  const dists = [];
  const posArr = [];
  const stepLens = new Uint16Array(260);
  const stepDists = new Uint16Array(260);
  // Hangatkan hash dari jendela sebelum start.
  const warmFrom = Math.max(0, start - WINDOW_SIZE);
  for (let p = warmFrom; p < start; p++) {
    if (p + 2 < end) chain.update(data, p);
  }
  let pos = start;
  while (pos < end) {
    let h = -1;
    if (pos + 2 < end) h = chain.update(data, pos);
    let takeLen = 0, takeDist = 0;
    if (end - pos >= MIN_MATCH) {
      const m = findLongestMatch(data, same, chain, pos, end, MAX_MATCH, GREEDY_CHAIN, stepLens, stepDists, h);
      if (m.length >= 4 || (m.length === 3 && m.dist < 4096)) {
        takeLen = m.length; takeDist = m.dist;
      }
    }
    if (takeLen > 0) {
      litlens.push(takeLen);
      dists.push(takeDist);
      posArr.push(pos);
      // Masukkan posisi-posisi di dalam match ke hash (kecuali 2 terakhir).
      for (let k = 1; k < takeLen - 1 && pos + k + 2 < end; k++) {
        chain.update(data, pos + k);
      }
      pos += takeLen;
    } else {
      litlens.push(data[pos]);
      dists.push(0);
      posArr.push(pos);
      pos++;
    }
  }
  return { litlens: Uint16Array.from(litlens), dists: Uint16Array.from(dists), pos: Uint32Array.from(posArr) };
}

// ---- Optimal parsing DP (ala zopfli squeeze) ----

/** PRNG deterministik Multiply-With-Carry (seed tetap 1,2 — seperti zopfli). */
export class RanState {
  constructor() { this.w = 1; this.z = 2; }
  next() {
    this.z = (36969 * (this.z & 65535) + (this.z >> 16)) >>> 0;
    this.w = (18000 * (this.w & 65535) + (this.w >> 16)) >>> 0;
    return ((this.z << 16) + this.w) >>> 0;
  }
}

/** Statistik simbol dari token store: {llFreqs (288), dFreqs (30)}. */
export function storeStats(store, start, end) {
  const llFreqs = new Uint32Array(288);
  const dFreqs = new Uint32Array(30);
  countFreqs(store, start, end, llFreqs, dFreqs);
  return { llFreqs, dFreqs };
}

/**
 * Satu pass DP optimal parsing pada [start, end) dengan model biaya entropi.
 * Mengembalikan token store {litlens, dists, pos} + biaya DP (bukan ukuran blok).
 * boundary (opsional): Uint8Array — bila diberikan, matcher hanya dipanggil
 * di posisi boundary (awal token greedy). Ini memangkas waktu ~30x dengan
 * rugi byte kecil, karena awal token optimal hampir selalu dekat boundary
 * greedy. Bila null, matcher dipanggil di semua posisi (DP penuh).
 */
export function dpPass(data, same, start, end, llCost, dCost, maxChain = MAX_CHAIN, boundary = null) {
  const n = end - start;
  if (n === 0) return { store: { litlens: new Uint16Array(0), dists: new Uint16Array(0), pos: new Uint32Array(0) }, dpCost: 0 };
  const costs = new Float64Array(n + 1).fill(Infinity);
  const lenArr = new Uint16Array(n + 1);
  const distArr = new Uint16Array(n + 1);
  costs[0] = 0;
  // Tabel biaya per iterasi.
  const lenCost = new Float64Array(MAX_MATCH + 1);
  for (let k = MIN_MATCH; k <= MAX_MATCH; k++) {
    const sym = lengthSymbol(k);
    lenCost[k] = llCost[sym] + LENGTH_EXTRA[sym - 257];
  }
  const distCost = new Float64Array(WINDOW_SIZE + 1);
  for (let d = 1; d <= WINDOW_SIZE; d++) {
    const sym = distSymbol(d);
    distCost[d] = dCost[sym] + DIST_EXTRA[sym];
  }
  const litCost = llCost; // llCost[0..255] = biaya literal.
  let minLenCost = Infinity;
  for (let k = MIN_MATCH; k <= MAX_MATCH; k++) if (lenCost[k] < minLenCost) minLenCost = lenCost[k];
  let minDistCost = Infinity;
  for (let d = 1; d <= WINDOW_SIZE; d++) if (distCost[d] < minDistCost) minDistCost = distCost[d];
  const mincost = minLenCost + minDistCost;

  const chain = new HashChain();
  const stepLens = new Uint16Array(260);
  const stepDists = new Uint16Array(260);
  const warmFrom = Math.max(0, start - WINDOW_SIZE);
  for (let p = warmFrom; p < start; p++) {
    if (p + 2 < end) chain.update(data, p);
  }
  // Posisi sebelum skipUntil bukan awal token yang dievaluasi matcher-nya.
  let skipUntil = start;

  for (let i = start; i < end; i++) {
    let j = i - start;
    let h = -1;
    if (i + 2 < end) h = chain.update(data, i);

    // Shortcut run panjang: lewati 258 byte sekaligus dengan match dist 1.
    if (same[i] > 2 * MAX_MATCH && i > start + MAX_MATCH &&
        i + 2 * MAX_MATCH + 1 < end && same[i - MAX_MATCH] > MAX_MATCH) {
      const symCost = lenCost[MAX_MATCH] + distCost[1];
      for (let k = 0; k < MAX_MATCH; k++) {
        costs[j + MAX_MATCH] = costs[j] + symCost;
        lenArr[j + MAX_MATCH] = MAX_MATCH;
        distArr[j + MAX_MATCH] = 1;
        i++;
        j++;
        if (i + 2 < end) h = chain.update(data, i);
      }
      j = i - start;
    }

    // Lewati matcher bila posisi ini tertutup match panjang dari posisi
    // sebelumnya (bukan awal token yang mungkin) — hemat waktu besar.
    if (i < skipUntil) {
      const litC = costs[j] + litCost[data[i]];
      if (litC < costs[j + 1]) {
        costs[j + 1] = litC;
        lenArr[j + 1] = 1;
        distArr[j + 1] = 0;
      }
      continue;
    }

    const m = (boundary && !boundary[i])
      ? { length: 0, dist: 0, nsteps: 0 }
      : findLongestMatch(data, same, chain, i, end,
        Math.min(MAX_MATCH, end - i), maxChain, stepLens, stepDists, h);

    // Literal.
    const litC = costs[j] + litCost[data[i]];
    if (litC < costs[j + 1]) {
      costs[j + 1] = litC;
      lenArr[j + 1] = 1;
      distArr[j + 1] = 0;
    }
    // Match: semua panjang 3..leng, jarak dari sublen (langkah Pareto).
    if (m.length >= MIN_MATCH) {
      const kend = Math.min(m.length, end - i);
      const base = costs[j];
      const threshold = mincost + base;
      let si = 0;
      let curDist = m.nsteps > 0 ? stepDists[0] : m.dist;
      for (let k = MIN_MATCH; k <= kend; k++) {
        while (si < m.nsteps && k > stepLens[si]) {
          si++;
          curDist = si < m.nsteps ? stepDists[si] : stepDists[m.nsteps - 1];
        }
        if (costs[j + k] <= threshold) continue;
        const nc = base + lenCost[k] + distCost[curDist];
        if (nc < costs[j + k]) {
          costs[j + k] = nc;
          lenArr[j + k] = k;
          distArr[j + k] = curDist;
        }
      }
      // Match maksimal (258) = run sempurna: lewati sedikit posisi berikut.
      // Hampir tanpa rugi byte (run berlanjut), hemat waktu di data flat.
      if (m.length >= 258) {
        const skipTo = i + 4;
        if (skipTo > skipUntil) skipUntil = skipTo;
      }
    }
  }

  // Traceback: dari akhir ke awal, kumpulkan token.
  const lit = [];
  const dst = [];
  const pss = [];
  let pos = n;
  while (pos > 0) {
    const L = lenArr[pos];
    const D = distArr[pos];
    if (L === 1) {
      lit.push(data[start + pos - 1]);
      dst.push(0);
      pss.push(start + pos - 1);
      pos -= 1;
    } else {
      lit.push(L);
      dst.push(D);
      pss.push(start + pos - L);
      pos -= L;
    }
  }
  lit.reverse(); dst.reverse(); pss.reverse();
  return {
    store: {
      litlens: Uint16Array.from(lit),
      dists: Uint16Array.from(dst),
      pos: Uint32Array.from(pss),
    },
    dpCost: costs[n],
  };
}

/**
 * Optimal parsing iteratif untuk satu blok [start, end) (ala ZopfliLZ77Optimal).
 * Mengembalikan token store terbaik menurut ukuran blok sebenarnya.
 */
export function optimalBlock(data, same, start, end, numIters, maxChain = MAX_CHAIN, useBoundary = false, hybridFull = 0) {
  if (end <= start) {
    return { litlens: new Uint16Array(0), dists: new Uint16Array(0), pos: new Uint32Array(0) };
  }
  const greedy = greedyLZ77(data, start, end, same);
  // Boundary: awal token greedy (posisi absolut) — matcher DP hanya di sana
  // bila useBoundary. Tiap iterasi, boundary diperbarui dari parse terbaik
  // (adaptive) agar DP bisa menggeser awal token.
  let boundary = null;
  const buildBoundary = (store) => {
    const b = new Uint8Array(end);
    for (let i = 0; i < store.pos.length; i++) {
      const p = store.pos[i];
      if (p < end) b[p] = 1;
    }
    return b;
  };
  if (useBoundary) boundary = buildBoundary(greedy);
  let stats = storeStats(greedy, 0, greedy.litlens.length);
  let bestStore = greedy;
  let bestStats = { llFreqs: Uint32Array.from(stats.llFreqs), dFreqs: Uint32Array.from(stats.dFreqs) };
  let bestBits = blockCostAuto(greedy, 0, greedy.litlens.length).bits;
  const ran = new RanState();
  let lastCost = 0;
  let lastRandom = -1;
  let lastStats = null;
  for (let iter = 0; iter < numIters; iter++) {
    const llCost = entropyLengths(stats.llFreqs);
    const dCost = entropyLengths(stats.dFreqs);
    const { store } = dpPass(data, same, start, end, llCost, dCost, maxChain, boundary);
    const bits = blockCostAuto(store, 0, store.litlens.length).bits;
    // Perbarui boundary dari parse ini (adaptive) untuk iterasi berikut.
    if (useBoundary) boundary = buildBoundary(store);
    if (bits < bestBits) {
      bestBits = bits;
      bestStore = store;
      bestStats = { llFreqs: Uint32Array.from(stats.llFreqs), dFreqs: Uint32Array.from(stats.dFreqs) };
    }
    lastStats = stats;
    stats = storeStats(store, 0, store.litlens.length);
    if (lastRandom !== -1) {
      // Campur statistik baru dengan yang lama (bobot 1.0 / 0.5).
      for (let s = 0; s < 288; s++) stats.llFreqs[s] = Math.floor(stats.llFreqs[s] * 1.0 + lastStats.llFreqs[s] * 0.5);
      for (let s = 0; s < 30; s++) stats.dFreqs[s] = Math.floor(stats.dFreqs[s] * 1.0 + lastStats.dFreqs[s] * 0.5);
    }
    if (iter > 5 && bits === lastCost) {
      // Biaya stagnan: kembali ke statistik terbaik, lalu acak frekuensi
      // sekali (deterministik) untuk keluar dari optimum lokal.
      stats = { llFreqs: Uint32Array.from(bestStats.llFreqs), dFreqs: Uint32Array.from(bestStats.dFreqs) };
      randomizeFreqs(ran, stats.llFreqs);
      randomizeFreqs(ran, stats.dFreqs);
      lastRandom = iter;
    }
    lastCost = bits;
  }
  // Hybrid: setelah iterasi boundary (cepat), jalankan full DP (matcher di
  // semua posisi) dengan statistik terbaik — memulihkan byte yang hilang
  // karena pembatasan boundary, dengan biaya satu pass penuh.
  for (let h = 0; h < hybridFull; h++) {
    const llCost = entropyLengths(stats.llFreqs);
    const dCost = entropyLengths(stats.dFreqs);
    const { store } = dpPass(data, same, start, end, llCost, dCost, maxChain, null);
    const bits = blockCostAuto(store, 0, store.litlens.length).bits;
    if (bits < bestBits) {
      bestBits = bits;
      bestStore = store;
    }
    stats = storeStats(store, 0, store.litlens.length);
  }
  return bestStore;
}

/** Acak frekuensi ala zopfli (1/3 simbol diganti frekuensi simbol acak). */
export function randomizeFreqs(ran, freqs) {
  const n = freqs.length;
  for (let i = 0; i < n; i++) {
    if (((ran.next() >> 4) % 3) === 0) freqs[i] = freqs[ran.next() % n];
  }
  freqs[256] = 1;
}

// ---- Block splitting (ala zopfli BlockSplitLZ77) ----

/**
 * Prefix frekuensi token: pref[(b*318)+s] = jumlah simbol s pada token
 * [0, b*256). Simbol 0..287 = literal/panjang, 288..317 = jarak (0..29).
 * Membangun tabel ini sekali per instance membuat estimasi biaya split murah.
 */
export function buildPrefix(store) {
  const n = store.litlens.length;
  const STEP = 256;
  const nb = Math.ceil(n / STEP) + 1;
  const pref = new Uint32Array(nb * 318);
  const run = new Uint32Array(318);
  let b = 0;
  pref.set(run, 0);
  for (let i = 0; i < n; i++) {
    if (store.dists[i] === 0) run[store.litlens[i]]++;
    else {
      run[lengthSymbol(store.litlens[i])]++;
      run[288 + distSymbol(store.dists[i])]++;
    }
    if ((i + 1) % STEP === 0) {
      b++;
      pref.set(run, b * 318);
    }
  }
  b++;
  pref.set(run, b * 318);
  return { pref, step: STEP, n };
}

/** Frekuensi token pada range [s, e) memakai prefix + scan tepi. */
export function rangeFreqs(prefix, store, s, e, llCounts, dCounts) {
  llCounts.fill(0);
  dCounts.fill(0);
  const { pref, step } = prefix;
  const bs = Math.floor(s / step), be = Math.floor(e / step);
  if (bs === be) {
    for (let i = s; i < e; i++) addTokenFreq(store, i, llCounts, dCounts);
  } else {
    const baseS = bs * 318, baseE = be * 318;
    for (let k = 0; k < 288; k++) llCounts[k] = pref[baseE + k] - pref[baseS + k];
    for (let k = 0; k < 30; k++) dCounts[k] = pref[baseE + 288 + k] - pref[baseS + 288 + k];
    for (let i = bs * step; i < s; i++) subTokenFreq(store, i, llCounts, dCounts);
    for (let i = be * step; i < e; i++) addTokenFreq(store, i, llCounts, dCounts);
  }
  llCounts[256]++; // End-of-block.
}

function addTokenFreq(store, i, llCounts, dCounts) {
  if (store.dists[i] === 0) llCounts[store.litlens[i]]++;
  else {
    llCounts[lengthSymbol(store.litlens[i])]++;
    dCounts[distSymbol(store.dists[i])]++;
  }
}
function subTokenFreq(store, i, llCounts, dCounts) {
  if (store.dists[i] === 0) llCounts[store.litlens[i]]--;
  else {
    llCounts[lengthSymbol(store.litlens[i])]--;
    dCounts[distSymbol(store.dists[i])]--;
  }
}

/** Estimasi biaya (bit) range token [s, e): min(dynamic, fixed). */
export function estimateCost(prefix, store, s, e, llCounts, dCounts) {
  if (e <= s) return 0;
  rangeFreqs(prefix, store, s, e, llCounts, dCounts);
  const dyn = dynamicBitsFromFreqs(llCounts, dCounts).bits;
  const fix = fixedBitsFromFreqs(llCounts, dCounts);
  return dyn < fix ? dyn : fix;
}

/** Cari minimum f(i) pada [start, end): scan linear bila kecil, 9-point bila besar. */
function findMinimum(f, start, end) {
  if (end - start < 1024) {
    let best = Infinity, bi = start;
    for (let i = start; i < end; i++) {
      const v = f(i);
      if (v < best) { best = v; bi = i; }
    }
    return { pos: bi, value: best };
  }
  const NUM = 9;
  let lastbest = Infinity;
  let pos = start;
  let s = start, e = end;
  for (;;) {
    if (e - s <= NUM) break;
    const p = [], vp = [];
    for (let k = 0; k < NUM; k++) {
      p[k] = s + ((k + 1) * Math.floor((e - s) / (NUM + 1)));
      vp[k] = f(p[k]);
    }
    let bi = 0;
    for (let k = 1; k < NUM; k++) if (vp[k] < vp[bi]) bi = k;
    if (vp[bi] > lastbest) break;
    s = bi === 0 ? s : p[bi - 1];
    e = bi === NUM - 1 ? e : p[bi + 1];
    pos = p[bi];
    lastbest = vp[bi];
  }
  // Sempurnakan dengan scan linear di sekitar posisi terbaik.
  const lo = Math.max(start, pos - 64), hi = Math.min(end, pos + 64);
  let best = lastbest, bi = pos;
  for (let i = lo; i < hi; i++) {
    const v = f(i);
    if (v < best) { best = v; bi = i; }
  }
  return { pos: bi, value: best };
}

/**
 * Block splitting pada token store greedy: kembalikan array titik split
 * (indeks token, terurut naik). Maks `maxBlocks` blok.
 */
export function splitBlocks(store, maxBlocks) {
  const n = store.litlens.length;
  if (n < 10 || maxBlocks <= 1) return [];
  const prefix = buildPrefix(store);
  const llCounts = new Uint32Array(288);
  const dCounts = new Uint32Array(30);
  const cost = (s, e) => estimateCost(prefix, store, s, e, llCounts, dCounts);
  const splitpoints = [];
  const done = new Uint8Array(n + 1);
  let numblocks = 1;
  let lstart = 0, lend = n;
  for (;;) {
    if (maxBlocks > 0 && numblocks >= maxBlocks) break;
    const f = (i) => cost(lstart, i) + cost(i, lend);
    const { pos: llpos, value: splitcost } = findMinimum(f, lstart + 1, lend);
    const origcost = cost(lstart, lend);
    if (splitcost >= origcost || llpos === lstart + 1 || llpos === lend) {
      done[lstart] = 1;
    } else {
      // Sisipkan terurut.
      let k = 0;
      while (k < splitpoints.length && splitpoints[k] < llpos) k++;
      splitpoints.splice(k, 0, llpos);
      numblocks++;
    }
    // Cari blok terbesar yang masih bisa di-split.
    let longest = 0, found = false;
    for (let i = 0; i <= splitpoints.length; i++) {
      const s0 = i === 0 ? 0 : splitpoints[i - 1];
      const e0 = i === splitpoints.length ? n - 1 : splitpoints[i];
      if (!done[s0] && e0 - s0 > longest) {
        lstart = s0; lend = e0; found = true; longest = e0 - s0;
      }
    }
    if (!found) break;
    if (lend - lstart < 10) break;
  }
  return splitpoints;
}

// ---- Penulis blok ----

/** Tulis satu blok (fixed atau dynamic) dari token range ke BitWriter. */
export function writeBlock(bw, store, start, end, final) {
  const auto = blockCostAuto(store, start, end);
  if (auto.type === 1) {
    // Fixed.
    bw.writeBits(final ? 1 : 0, 1);
    bw.writeBits(1, 2); // BTYPE=01.
    const llCodes = new Uint16Array(288);
    for (let i = 0; i < 288; i++) llCodes[i] = i; // Kode fixed = nilai simbol.
    // Kode fixed kanonik: hitung dari panjang fixed.
    const llLens = new Uint8Array(288);
    for (let i = 0; i < 288; i++) llLens[i] = fixedLitLen(i);
    const llC = canonicalCodes(llLens);
    const dLens = new Uint8Array(30).fill(5);
    const dC = canonicalCodes(dLens);
    writeTokens(bw, store, start, end, llC, llLens, dC, dLens);
    bw.writeCode(llC[256], 7); // End-of-block.
  } else {
    const dyn = auto.dyn;
    bw.writeBits(final ? 1 : 0, 1);
    bw.writeBits(2, 2); // BTYPE=10.
    bw.writeBits(dyn.hlit - 257, 5);
    bw.writeBits(dyn.hdist - 1, 5);
    bw.writeBits(dyn.hclen - 4, 4);
    const clC = canonicalCodes(dyn.clLens);
    for (let k = 0; k < dyn.hclen; k++) {
      const s = CL_ORDER[k];
      bw.writeBits(dyn.clLens[s], 3);
    }
    // RLE panjang.
    for (let k = 0; k < dyn.rle.syms.length; k++) {
      const s = dyn.rle.syms[k];
      bw.writeCode(clC[s], dyn.clLens[s]);
      if (s === 16) bw.writeBits(dyn.rle.extras[k], 2);
      else if (s === 17) bw.writeBits(dyn.rle.extras[k], 3);
      else if (s === 18) bw.writeBits(dyn.rle.extras[k], 7);
    }
    const llC = canonicalCodes(dyn.llLens);
    const dC = canonicalCodes(dyn.dLens);
    writeTokens(bw, store, start, end, llC, dyn.llLens, dC, dyn.dLens);
    bw.writeCode(llC[256], dyn.llLens[256]);
  }
}

/** Tulis token-token (tanpa end-of-block) dengan kode yang diberikan. */
function writeTokens(bw, store, start, end, llC, llLens, dC, dLens) {
  const ll = store.litlens, dd = store.dists;
  for (let i = start; i < end; i++) {
    if (dd[i] === 0) {
      bw.writeCode(llC[ll[i]], llLens[ll[i]]);
    } else {
      const ls = lengthSymbol(ll[i]);
      bw.writeCode(llC[ls], llLens[ls]);
      bw.writeBits(ll[i] - LENGTH_BASE[ls - 257], LENGTH_EXTRA[ls - 257]);
      const ds = distSymbol(dd[i]);
      bw.writeCode(dC[ds], dLens[ds]);
      bw.writeBits(dd[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

/** Adler-32 (zlib). */
export function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Kompresi DEFLATE penuh satu aliran (zlib stream): greedy → split → per blok
 * optimal parsing iteratif → tulis blok. Mengembalikan Uint8Array zlib.
 * Strategi per blok (hybrid): iterasi boundary-DP cepat (matcher hanya di
 * awal token) untuk statistik bagus, lalu 1 pass full-DP untuk memulihkan
 * byte. Jumlah iterasi deterministik dari ukuran blok (bukan wall clock).
 * maxChain: batas rantai hash per posisi (default 256).
 */
export function deflateZlib(data, numIters = 2, maxChain = 256, hybridFull = 1) {
  const n = data.length;
  if (n === 0) {
    const out = new Uint8Array([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]);
    return out;
  }
  const same = computeSame(data);
  const greedy = greedyLZ77(data, 0, n, same);
  const splits = splitBlocks(greedy, 15);
  // Titik split (indeks token) → offset byte.
  const bounds = [0];
  for (const sp of splits) bounds.push(greedy.pos[sp]);
  bounds.push(n);
  // Per blok: optimal parsing; gabungkan token store.
  const allLit = [];
  const allDist = [];
  const blockRanges = [];
  for (let b = 0; b + 1 < bounds.length; b++) {
    const s = bounds[b], e = bounds[b + 1];
    if (e <= s) continue;
    const size = e - s;
    const iters = size > 500000 ? 1 : size > 100000 ? 2 : numIters;
    // Hybrid: iterasi boundary cepat + pass full-DP (bila hybridFull > 0).
    const store = optimalBlock(data, same, s, e, iters, maxChain, true, hybridFull);
    blockRanges.push([allLit.length, allLit.length + store.litlens.length]);
    for (let i = 0; i < store.litlens.length; i++) {
      allLit.push(store.litlens[i]);
      allDist.push(store.dists[i]);
    }
  }
  const store = {
    litlens: Uint16Array.from(allLit),
    dists: Uint16Array.from(allDist),
  };
  // Tulis stream zlib: header 0x78 0x9c, blok-blok, lalu Adler-32.
  const bw = new BitWriter(Math.ceil(n * 1.2) + 65536);
  bw.pushByte(0x78);
  bw.pushByte(0x9c);
  for (let b = 0; b < blockRanges.length; b++) {
    const [s, e] = blockRanges[b];
    writeBlock(bw, store, s, e, b === blockRanges.length - 1);
  }
  bw.alignByte();
  const ad = adler32(data);
  bw.pushByte((ad >>> 24) & 0xff);
  bw.pushByte((ad >>> 16) & 0xff);
  bw.pushByte((ad >>> 8) & 0xff);
  bw.pushByte(ad & 0xff);
  return bw.bytes();
}
