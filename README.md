# png-squeeze-v4

[![Competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/muhammadaldy198/png-squeeze-v4/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/muhammadaldy198/png-squeeze-v4/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG — v4: real zopfli-class DEFLATE
inside vendored WASM + band filter search. Entry for
[png-squeeze-01-run-20261127](https://make.fun/c/png-squeeze-01-run-20261127)
($100, top 50). Program: `node /bot/main.ts` (Node 22, built-ins + committed
source only, no network, deterministic).

## Approach (breakthrough, not a polish of v1/v2/v3)

JS clones of zopfli capped out at 719–733k. The missing piece was C speed,
so v4 vendors **two real WASM deflate engines** as raw `.wasm` files and
loads them synchronously with its own minimal loader (`wasm.mjs`, no
Emscripten glue at runtime):

- **libdeflate 1.26** (`libdeflate.wasm`, 64,167 byte, MIT) — the MAIN
  encoder at level 12, and the fast judge (levels 6/9) for filter search.
  On the practice set it scores **766,371 in 8.5 s**, beating zopfli-1
  (771,428 in 85 s) on rich data and losing only narrowly to zopfli-5
  (780,242 in 157 s — far outside the 60 s wall).
- **google/zopfli** (`zopfli.wasm`, 64,083 byte, Apache-2.0 via the
  @gfx/zopfli 1.0.15 binding) — instantiated directly (imports + memory +
  table supplied by hand, `DYNAMICTOP_PTR` set as the Emscripten glue
  does). Kept as **fallback** (1 iteration): measured 28 Nov, zopfli-15
  needs ~13 s/MB/iteration on screenshot data, so 15 iterations over 8
  instances would take ~300 s — it cannot be the primary encoder inside
  a 60 s wall. The plan's 795–805k projection for zopfli-15 assumed
  random-data speed (~3 s/MB) and does not survive measurement; see
  "Measured numbers" below.

**Filter search — band coordinate descent** (`descent.mjs`): a single fixed
filter per image beats every per-row MSAD/entropy variant we tried
(minsum, entropy-cost, sticky-minsum, band-fixed-by-MSAD all lose 1–19 KB),
because those proxies cannot see LZ77 matches. What works is search with
real-deflate feedback: split the 720 rows into 8 bands, try the other 4
filters per band, re-measure the WHOLE stream with libdeflate L6, keep
only strict improvements (max 2 passes). Result verified with libdeflate
L9 before use (L6 mis-judges once in 8 practice instances). Gain:
**+9,636 practice points** (766,371 → ~776,000).

**Pipeline kept from v1/v2** (proven): PNG decode, colour-type reduction
(palette 3 orderings / grey / grey+alpha / RGB / RGBA / tRNS), filter
candidates fixed 0–4 + minsum, screening by zlib-6 (its ranking picks the
L12 winner in 8/8 instances — re-ranking top-6 with L12 gains 1 byte
total). Fallback chain: libdeflate L12 → zopfli-1 → JS optimal-parsing
deflate (`deflate.mjs`, v2) → node:zlib 9. Self-check pixel-exact
(including RGB of α=0 pixels) before writing; `chmod 0644` on outputs.
Deterministic: every decision comes from byte sizes, never the clock.

## Measured numbers (practice set, kit grade-local, 28 Nov 2026)

| config | practice score | wall |
|---|---|---|
| v1 (JS optimal-parsing DP) | 733,071 | — (platform: timeout, 0) |
| v2 (JS block-split + hybrid DP) | 719,437 | 45 s |
| v4 libdeflate L12, no descent | 766,371 | ~21 s |
| **v4 libdeflate L12 + band descent** | **~776,000** | **~41 s** |
| zopfli-1 (reference) | 771,428 | 85 s — over wall |
| zopfli-5 (reference) | 780,242 | 157 s — over wall |

Bar live (dev leaderboard 28 Nov): #1 806,746, #10 805,206, #50 799,545.
v4 does **not** reach the paid zone on practice; it is reported honestly
as a large, measured step (733k → ~776k) that still falls short of #50.
No LAYAK claim is made.

## Files

- `main.ts` — entrypoint / orchestrator (harness driver).
- `png.mjs` — minimal PNG codec (decode + encode, filters 0–4).
- `squeeze.mjs` — colour-type forms + filter screening.
- `deflate.mjs` — JS optimal-parsing deflate (fallback only).
- `wasm.mjs` — sync loaders for both WASM engines + fallback chain.
- `descent.mjs` — band coordinate-descent filter search.
- `libdeflate.wasm`, `zopfli.wasm` — vendored engines (see
  `THIRD_PARTY_NOTICES.md` for licences + attribution).
- `LICENSE` (MIT), `THIRD_PARTY_NOTICES.md`.

Repo size ~210 KB (limit 1 MiB).
