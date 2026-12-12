/**
 * What the build hands the driver's lib/index.js in place of its WebAssembly loader, lib/wasm.js (build-steps.mjs,
 * fact 2): every name lib/index.js reads from that loader, each a function that throws, and `wasm`, the loader's own
 * record of them. The driver reaches one of them only for an attach, a create or a drop whose options ask for the
 * WebAssembly engine (`wasm`, added in node-firebird 2.23.0), which this package never sets (src/connection.ts), so in
 * this package each throw is a defect named, never a path taken. The WebAssembly loader would `require` the optional
 * peer `firebird-wasm`, or a module named by an environment variable; this module loads nothing.
 */
"use strict";

const WASM_ABSENT =
  "The WebAssembly Firebird engine is not part of this package: it attaches to a server over the wire protocol only.";

function absent() {
  throw new Error(WASM_ABSENT);
}

exports.WASM_ABSENT = WASM_ABSENT;
exports.hasWasmDriver = absent;
exports.loadWasmDriver = absent;
exports.attachWasm = absent;
exports.createWasm = absent;
exports.attachOrCreateWasm = absent;
exports.dropWasm = absent;
exports.poolWasm = absent;
exports.wasm = Object.freeze({
  isAvailable: absent,
  loadDriver: absent,
  attach: absent,
  create: absent,
  attachOrCreate: absent,
  drop: absent,
  pool: absent,
  attachAsync: absent,
  createAsync: absent,
  attachOrCreateAsync: absent,
  dropAsync: absent,
});
