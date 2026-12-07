'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listenWithFallback, writePortFile } = require('../electron/listen');

const close = (s) => new Promise((r) => s.close(r));

test('listenWithFallback uses the preferred port when free and any free port when taken', async () => {
  const first = http.createServer();
  const port = await listenWithFallback(first, 0);
  assert.ok(port > 0);

  const second = http.createServer();
  const other = await listenWithFallback(second, port);
  assert.notEqual(other, port);
  assert.equal(second.address().port, other);
  await close(second);
  await close(first);
});

test('writePortFile records the port for agents', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-port-'));
  writePortFile(path.join(dir, 'cfg'), 4750);
  assert.equal(fs.readFileSync(path.join(dir, 'cfg', 'port'), 'utf8').trim(), '4750');
});
