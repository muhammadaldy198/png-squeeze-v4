# Third-party notices — png-squeeze-v4

This entry vendors two compiled WebAssembly modules. Their sources are
NOT copied into this repository as source code; only the compiled `.wasm`
bytes are committed, with attribution and licence terms below. The
repository's own code (main.ts, png.mjs, squeeze.mjs, deflate.mjs,
wasm.mjs, descent.mjs) is MIT-licensed, see LICENSE.

## 1. libdeflate.wasm — libdeflate 1.26

- Source: https://github.com/ebiggers/libdeflate
- WASM build: libdeflate-wasm 1.0.0 (Konvetto),
  https://github.com/Konvetto/libdeflate-wasm
- Licence: MIT (see below). Copyright (c) Eric Biggers, and the
  libdeflate-wasm contributors.
- What is vendored: `dist/libdeflate.wasm` (64,167 bytes) from the
  libdeflate-wasm 1.0.0 npm tarball, byte-for-byte. The package's
  `index.js` loader was NOT copied; `wasm.mjs` in this repo implements
  the same minimal loading sequence (one `env` import,
  `_initialize()`, `libdeflate_alloc_compressor` /
  `libdeflate_zlib_compress(_bound)`, `malloc`/`free`) from the
  package's public API documentation.

MIT License (libdeflate):

    Permission is hereby granted, free of charge, to any person obtaining
    a copy of this software and associated documentation files (the
    "Software"), to deal in the Software without restriction, including
    without limitation the rights to use, copy, modify, merge, publish,
    distribute, sublicense, and/or sell copies of the Software, and to
    permit persons to whom the Software is furnished to do so, subject
    to the following conditions:

    The above copyright notice and this permission notice shall be
    included in all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
    EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
    MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
    IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
    CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
    TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
    SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## 2. zopfli.wasm — google/zopfli via @gfx/zopfli 1.0.15

- Source: https://github.com/google/zopfli (Apache License 2.0)
- Binding: https://github.com/gfx/universal-zopfli-js (@gfx/zopfli
  1.0.15; the binding itself is also Apache-2.0 / MIT — see its
  LICENSE.md in the npm package).
- Licence: Apache License, Version 2.0
  (http://www.apache.org/licenses/LICENSE-2.0).
- What is vendored: the raw `.wasm` bytes (64,083 bytes) decoded from
  `dist/libzopfli-wasm.json` (base64) of the @gfx/zopfli 1.0.15 npm
  tarball, byte-for-byte. The package's Emscripten glue
  (`dist/libzopfli.js`) was NOT copied; `wasm.mjs` in this repo
  instantiates the module directly, providing the imports the glue
  provides (module "a": `_exit`, `_fd_write`, `_fd_seek`,
  `_emscripten_memcpy_big`, `_emscripten_resize_heap`, `_fd_close`,
  plus `memory` and `table`), setting `DYNAMICTOP_PTR` (10624) to
  `DYNAMIC_BASE` (5253664) and calling `__wasm_call_ctors`, all values
  read from that glue file. The exported-function mapping
  (g=__wasm_call_ctors, h=_malloc, i=_deallocate,
  j=_createZopfliJsOutput, k=_getBuffer, l=_getBufferSize, m=_compress)
  was likewise read from the glue.

Apache License 2.0 — full text at
http://www.apache.org/licenses/LICENSE-2.0. In short: you may use,
modify and distribute this software under the terms of that licence;
a copy of the licence must accompany redistributions.
