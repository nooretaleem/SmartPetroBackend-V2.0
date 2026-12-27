const buffer = require('node:buffer');
const BufferRef = buffer.Buffer;
if (!buffer.SlowBuffer) {
  buffer.SlowBuffer = BufferRef;
}
if (typeof globalThis !== 'undefined' && !globalThis.SlowBuffer) {
  globalThis.SlowBuffer = BufferRef;
}
const app = require('../server');
module.exports = app;
