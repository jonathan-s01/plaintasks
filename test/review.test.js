'use strict';

// Regression tests from a code review: file safety, undo, dates and Jira sync edge cases. Synthetic files only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { App } = require('../src/app');
const { Index } = require('../src/indexer');
const { applyOp } = require('../src/ops');
const { migrate } = require('../src/migrate');
const { decode, replaceLine, UnsupportedFileError } = require('../src/writer');

const NOW = () => new Date(2026, 10, 16, 9, 0, 0);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pt-review-'));

function setup(files, folder = {}) {
  const root = tmp();
  const notes = path.join(root, 'notes');
  const cfg = path.join(root, 'cfg');
  fs.mkdirSync(notes);
  fs.mkdirSync(cfg);
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(notes, rel), body);
  const secretApi = { getJiraToken: () => null, setJiraToken() {}, clearJiraToken() {} };
  const app = new App({ dir: cfg, now: NOW, opener() {}, secretApi });
  app.setFolders([{ path: notes, ...folder }]);
  const read = (f) => fs.readFileSync(path.join(notes, f), 'utf8');
  const find = (text) => app.index.tasks.find((t) => t.text === text);
  return { root, notes, app, read, find };
}

// ---- writer ----

test('a UTF-8 file with a BOM and a byte that is not UTF-8 is refused, not rewritten with a replacement character', () => {
  const file = path.join(tmp(), 'a.txt');
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('@ one\ncaf'), Buffer.from([0xe9]), Buffer.from('\n')]);
  fs.writeFileSync(file, bytes);
  assert.throws(() => replaceLine(file, { lineIndex: 0, expected: '@ one', replacement: '+ one' }), UnsupportedFileError);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('a UTF-16 file with an odd number of bytes is refused, not cut short', () => {
  assert.throws(() => decode(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('@ one', 'utf16le'), Buffer.from([0x41])])), UnsupportedFileError);
});

test('writing through a symbolic link changes the real file and keeps the link', () => {
  const dir = tmp();
  const real = path.join(dir, 'real.txt');
  const link = path.join(dir, 'link.txt');
  fs.writeFileSync(real, '@ one\n');
  fs.symlinkSync(real, link);
  replaceLine(link, { lineIndex: 0, expected: '@ one', replacement: '+ one' });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), '+ one\n');
});

test('a short write (disk nearly full) never leaves a cut-off file', (t) => {
  const file = path.join(tmp(), 'a.txt');
  fs.writeFileSync(file, '@ one\n@ two\n@ three\n');
  const real = fs.writeSync;
  t.mock.method(fs, 'writeSync', (fd, buf, off = 0, len = buf.length - off, ...rest) => real(fd, buf, off, Math.min(len, 5), ...rest));
  replaceLine(file, { lineIndex: 0, expected: '@ one', replacement: '+ one' });
  assert.equal(fs.readFileSync(file, 'utf8'), '+ one\n@ two\n@ three\n');
});

// ---- line edits ----

test('removing a token from the start of a plain task line does not indent it under the task above', () => {
  const ctx = { unmarkedMode: 'tasks', today: NOW() };
  assert.equal(applyOp('p:high call Sam', 'priority', null, ctx), 'call Sam');
  assert.equal(applyOp('\tdue:2026-11-20 call Sam', 'due', null, ctx), '\tcall Sam');
});

test('in a file where plain lines are tasks, a new name that starts with a task symbol is refused', async () => {
  const { app, read, find } = setup({ 'a.txt': 'buy milk\n' }, { unmarked: 'tasks' });
  await assert.rejects(() => app.action({ id: find('buy milk').id, op: 'edit', value: { text: '+ milk' } }), /symbol/);
  assert.equal(read('a.txt'), 'buy milk\n');
});

test('editing an "&note" written without a space changes the file', async () => {
  const { app, read, find } = setup({ 'a.txt': '@ call Sam\n&old note\n' });
  await app.action({ id: find('call Sam').id, op: 'edit', value: { text: 'call Sam', notes: ['new note'] } });
  assert.equal(read('a.txt'), '@ call Sam\n&new note\n');
});

// ---- undo ----

test('after 100 changes, undo of an answered question still restores the file in one step', async () => {
  const { app, read, find } = setup({ 'a.txt': '? which code\n@ other\n' });
  for (let i = 0; i < 101; i += 1) await app.action({ id: find('other').id, op: 'important' });
  const before = read('a.txt');
  await app.action({ id: find('which code').id, op: 'question', value: { answer: 'the blue one' } });
  assert.notEqual(read('a.txt'), before);
  app.undo();
  assert.equal(read('a.txt'), before);
  assert.ok(app.undoStack.length <= 101);
});

test('undoing a move between files changes neither file when one of them was edited since', async () => {
  const { notes, app, read, find } = setup({ 'a.txt': '@ one\n@ two\n', 'b.txt': '@ three\n' });
  const list = (await app.action({ op: 'listCreate', value: { name: 'B', file: path.join(notes, 'b.txt'), fileTasks: true } })).listId;
  await app.action({ id: find('one').id, op: 'listAdd', list });
  fs.appendFileSync(path.join(notes, 'b.txt'), '@ added elsewhere\n');
  assert.throws(() => app.undo(), /Nothing was written/);
  assert.equal(read('a.txt'), '@ two\n', 'the task is not copied back while it is still in the other file');
  assert.equal(read('b.txt'), '@ three\n@ one\n@ added elsewhere\n');
});

test('converting "& Started" on a last line without a line break can be undone', () => {
  const { app, read } = setup({ 'a.txt': '@ one\n& Started 2026-11-02' });
  app.convertStarted();
  assert.equal(read('a.txt'), '@ one start:2026-11-02');
  app.undo();
  assert.equal(read('a.txt'), '@ one\n& Started 2026-11-02');
});

// ---- index ----

test('a new day counts as a change, so an open window moves tasks to Overdue and Due today', () => {
  const { notes } = setup({ 'a.txt': '@ one due:2026-11-17\n' });
  const index = new Index({ getConfig: () => ({ folders: [{ path: notes, unmarked: 'notes', excluded: [], overrides: {} }] }) });
  index.refresh(new Date(2026, 10, 16, 23, 59));
  let changes = 0;
  index.on('change', () => { changes += 1; });
  index.refresh(new Date(2026, 10, 16, 23, 59, 30));
  assert.equal(changes, 0);
  index.refresh(new Date(2026, 10, 17, 0, 1));
  assert.equal(changes, 1);
});

// ---- migrate ----

test('migrate-buckets keeps the file permissions', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'b.txt'), 'Buckets\n~ Ops goal:ops jira:label\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'Team\n\n@ one goal:ops\n@ two goal:ops\n@ three goal:ops\n');
  fs.chmodSync(path.join(dir, 'a.txt'), 0o600);
  assert.ok(migrate(dir, { write: true }).written);
  assert.match(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), /^Team goal:ops\n/);
  assert.equal(fs.statSync(path.join(dir, 'a.txt')).mode & 0o777, 0o600);
});

test('an error during a background rescan does not stop the app', async (t) => {
  const index = new Index({ getConfig: () => ({ folders: [] }) });
  const logged = t.mock.method(console, 'error', () => {});
  index.watch();
  index.refresh = () => { throw new Error('disk problem'); };
  index.kick();
  await new Promise((r) => { setTimeout(r, 400); });
  index.unwatch();
  assert.equal(logged.mock.callCount(), 1);
});
