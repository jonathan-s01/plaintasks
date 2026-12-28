'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { JSDOM, VirtualConsole } = require('jsdom');
const axe = require('axe-core');
const { App } = require('../src/app');
const { createServer } = require('../src/server');

async function boot(files, { askMylist = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-ui-'));
  const notes = path.join(root, 'notes');
  fs.mkdirSync(notes);
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(notes, rel), body);
  const cfg = path.join(root, 'cfg');
  fs.mkdirSync(cfg);
  const app = new App({ dir: cfg, now: () => new Date(2026, 10, 16, 9), opener: () => {}, secretApi: { getJiraToken: () => null, setJiraToken() {}, clearJiraToken() {} } });
  app.setFolders([{ path: notes }]);
  if (!askMylist) app.stateData.mylistAsked = true;
  const server = createServer(app, { token: 'test-token' });
  await server.listen(0);
  const port = server.address().port;
  return { app, notes, port, base: `http://127.0.0.1:${port}`, close: () => server.close() };
}

function get(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

async function openPage(env, page = '/') {
  const dom = await JSDOM.fromURL(`${env.base}${page}`, {
    runScripts: 'dangerously',
    resources: 'usable',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole().sendTo(console),
    beforeParse(window) {
      window.fetch = (u, o) => fetch(new URL(u, env.base), o);
      window.EventSource = class { addEventListener(name, fn) { if (name === 'changed') window.fileChanged = () => fn({ data: JSON.stringify({ recentlyWrote: false }) }); } close() {} };
      window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
      window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
    },
  });
  return dom;
}

async function waitFor(fn, what) {
  for (let i = 0; i < 250; i += 1) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${typeof what === "function" ? what() : what}`);
}

function curView(doc) {
  const tab = doc.querySelector('#tabs [aria-current]');
  const side = doc.querySelector('#side-tree [aria-current]');
  return side && side.dataset.nav.startsWith('view:') ? side.dataset.nav.slice(5) : tab ? tab.dataset.nav : '';
}

async function openMenu(win, target, what) {
  const doc = win.document;
  key(win, target, 'Enter');
  await waitFor(() => !doc.getElementById('inspector').hidden, `inspector ${what}`);
  doc.getElementById('insp-more').click();
  await waitFor(() => doc.getElementById('actions-dialog').hasAttribute('open'), what);
}

function key(win, target, k) {
  target.dispatchEvent(new win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}

test('server rejects missing tokens, foreign hosts and non-JSON posts', async () => {
  const env = await boot({ 'a.txt': '@ one\n' });
  try {
    assert.equal((await get(env.port, '/api/summary')).status, 403);
    assert.equal((await get(env.port, '/api/summary', { 'x-plaintasks-token': 'test-token', Host: 'evil.example' })).status, 403);
    const ok = await get(env.port, '/api/summary', { 'x-plaintasks-token': 'test-token' });
    assert.equal(ok.status, 200);
    const page = await get(env.port, '/');
    assert.match(page.headers['content-security-policy'], /script-src 'self'/);
    assert.ok(page.body.includes('content="test-token"'));
    const post = await fetch(`${env.base}/api/undo`, { method: 'POST', headers: { 'x-plaintasks-token': 'test-token', 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(post.status, 415);
  } finally {
    env.close();
  }
});

test('default list says collapsed or expanded only on rows that can open', async () => {
  const env = await boot({ 'a.txt': '@ parent task\n\t@ child task\n@ lone task\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    await waitFor(() => rows().length === 3, 'items');
    assert.equal(tree.getAttribute('role'), 'listbox');
    assert.ok(rows().every((r) => !r.hasAttribute('aria-expanded')));
    const said = (r) => r.textContent.replace(r.querySelector('.meta') ? r.querySelector('.meta').textContent : '', '').replace(/\s+/g, ' ').trim();
    assert.equal(said(rows()[0]), 'parent task. task. Expanded. Open.');
    assert.equal(said(rows()[1]), 'child task. subtask. Level 2. Open.');
    assert.equal(said(rows()[2]), 'lone task. task. Open.');
    key(window, rows()[0], 'ArrowLeft');
    await waitFor(() => rows().length === 2, 'collapsed');
    assert.equal(said(rows()[0]), 'parent task. task. Collapsed. Open.');
  } finally {
    await env.close();
  }
});

test('pressing a view key announces the view name before anything else', async () => {
  const env = await boot({ 'a.txt': '@ call Sam\n\nstray line\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    await waitFor(() => doc.querySelectorAll('[role=option]').length > 0, 'items');
    const heard = [];
    new window.MutationObserver(() => heard.push(doc.getElementById('live').textContent)).observe(doc.getElementById('live'), { childList: true, characterData: true, subtree: true });
    key(window, doc.querySelector('[role=option]'), '0');
    await waitFor(() => heard.length >= 2, 'announcements');
    assert.equal(heard[0], "Triage unmarked lines.");
    assert.notEqual(heard[heard.length - 1], heard[0]);
  } finally {
    await env.close();
  }
});

test('shift+d opens Recently added: the new task is read with when it was added, can be acted on, and passes axe', async () => {
  const env = await boot({ 'a.txt': 'Work\n@ old task\n' });
  try {
    fs.appendFileSync(path.join(env.notes, 'a.txt'), '@ fresh task\n');
    env.app.index.refresh(env.app.now());
    const { window } = await openPage(env);
    const doc = window.document;
    await waitFor(() => doc.querySelectorAll('[role=option]').length > 0, 'items');
    key(window, doc.querySelector('[role=option]'), 'D');
    await waitFor(() => curView(doc) === 'recent' && doc.querySelectorAll('[role=option]').length === 1, 'recent view');
    const row = doc.querySelector('[role=option]');
    assert.match(row.textContent, /fresh task/);
    assert.match(row.textContent, /Added today at 9 am/);
    assert.ok(Array.from(doc.querySelectorAll('#side-tree button')).some((b) => /^Recently added/.test(b.textContent)));
    key(window, row, 'x');
    await waitFor(() => /\+@ fresh task/.test(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8')), 'done');
    window.eval(axe.source);
    const r = await window.axe.run(doc, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join(', '));
    window.close();
  } finally {
    await env.close();
  }
});

test('?ui=tree is a tree with roving tabindex; keyboard moves, collapses and completes', async () => {
  const env = await boot({ 'a.txt': 'Project\n@ parent task due:2026-11-20\n\t@ child task\n< reply to Sam\n' });
  try {
    const dom = await openPage(env, '/?ui=tree');
    const { window } = dom;
    const doc = window.document;
    const tree = doc.getElementById('tree');
    await waitFor(() => tree.querySelectorAll('[role=treeitem]').length === 3, 'items');
    assert.equal(tree.getAttribute('role'), 'tree');
    assert.equal(tree.getAttribute('aria-labelledby'), 'list-heading');
    const rows = () => [...tree.querySelectorAll('[role=treeitem]')];
    assert.equal(rows().filter((r) => r.tabIndex === 0).length, 1, 'exactly one tab stop');
    assert.equal(doc.activeElement, rows()[0]);
    assert.match(rows()[0].textContent, /parent task\. .*Open\. .*Due .*Nov 20/);
    assert.equal(rows()[0].querySelector('.text').tagName, 'H3', 'task names are headings (experiment)');
    const meta = rows()[0].querySelector('.meta');
    assert.match(meta.textContent, /Due .*List Project, line 2/);
    assert.equal(meta.getAttribute('aria-hidden'), 'true', 'rows speak only status and name');
    assert.equal(doc.getElementById('actions-dialog').getAttribute('aria-describedby'), 'actions-details');

    key(window, doc.activeElement, '?');
    assert.ok(doc.getElementById('help-dialog').hasAttribute('open'), 'help opens');
    assert.equal(doc.activeElement, doc.getElementById('help-title'), 'help starts at its heading');
    key(window, doc.body, 'Escape');
    assert.ok(!doc.getElementById('help-dialog').hasAttribute('open'), 'Escape closes help even with focus outside it');
    await waitFor(() => doc.activeElement === rows()[0], 'focus back on the task');
    assert.equal(rows()[0].getAttribute('aria-expanded'), 'true');
    assert.equal(rows()[1].getAttribute('aria-level'), '2');

    key(window, doc.activeElement, 'ArrowDown');
    assert.equal(doc.activeElement, rows()[1]);
    key(window, doc.activeElement, 'ArrowLeft');
    assert.equal(doc.activeElement, rows()[0], 'left on a leaf moves to the parent');
    key(window, doc.activeElement, 'ArrowLeft');
    assert.equal(rows().length, 2);
    assert.equal(rows()[0].getAttribute('aria-expanded'), 'false');
    key(window, doc.activeElement, 'ArrowRight');
    assert.equal(rows().length, 3);

    key(window, doc.activeElement, 'x');
    await waitFor(() => /Marked done: parent task/.test(doc.getElementById('live').textContent), 'live announcement');
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /^\+.* parent task due:2026-11-20 done:2026-11-16$/m);
    await waitFor(() => tree.contains(doc.activeElement), 'focus stays in list');
    key(window, doc.activeElement, 'u');
    await waitFor(() => /Undid change/.test(doc.getElementById('live').textContent), 'undo announcement');
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /^@ parent task due:2026-11-20$/m);

    key(window, doc.activeElement, '5');
    await waitFor(() => /Waiting on me/.test(doc.getElementById('list-heading').textContent), 'view switch');
    assert.equal(rows().length, 1);
    window.close();
  } finally {
    env.close();
  }
});

for (const [name, page] of [['list page', '/'], ['settings page', '/setup'], ['tree layout', '/?ui=tree']]) {
  test(`axe finds no violations on the ${name}`, async () => {
    const env = await boot({ 'a.txt': 'Project\n@ one\n\t@ two\n' });
    try {
      const dom = await openPage(env, page);
      const { window } = dom;
      await waitFor(() => window.document.querySelector('[role=treeitem],[role=option],#folders section'), 'content');
      window.eval(axe.source);
      const results = await window.axe.run(window.document, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
      const found = Array.from(results.violations, (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
      assert.equal(found.length, 0, found.join('\n'));
      window.close();
    } finally {
      env.close();
    }
  });
}

test('My list: l adds, g grabs, arrows reorder with announcements, Enter drops', async () => {
  const env = await boot({ 'a.txt': '@ one\n@ two\n@ three\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    await waitFor(() => rows().length === 3, 'items');
    for (let i = 0; i < 3; i += 1) {
      const before = live();
      key(window, doc.activeElement, 'l');
      await waitFor(() => live() !== before || /Added to My list/.test(live()), 'added');
      await waitFor(() => /On list: My list/.test(rows()[i].textContent), 'marker');
      key(window, doc.activeElement, 'ArrowDown');
    }
    key(window, doc.activeElement, '-');
    await waitFor(() => /My list/.test(doc.getElementById('list-heading').textContent) && rows().length === 3, 'my list view');
    assert.deepEqual(rows().map((r) => /(one|two|three)\./.exec(r.textContent)[1]), ['one', 'two', 'three']);

    key(window, rows()[0], 'g');
    await waitFor(() => /Picked up: one/.test(live()), 'grab announced');
    assert.equal(doc.getElementById('grab-status').hidden, false);
    key(window, doc.activeElement, 'ArrowDown');
    await waitFor(() => /position 2 of 3: one/.test(live()), 'move announced');
    await waitFor(() => /one\./.test(rows()[1].textContent) && doc.activeElement === rows()[1], 'focus follows item');
    assert.equal(doc.getElementById('grab-status').hidden, false);
    key(window, doc.activeElement, 'Enter');
    await waitFor(() => /Dropped at position 2 of 3: one/.test(live()), 'drop announced');
    assert.equal(doc.getElementById('grab-status').hidden, true);
    assert.deepEqual(env.app.view({ view: 'list:mylist', q: '', showCompleted: false }).items.map((i) => i.text), ['two', 'one', 'three']);
    window.close();
  } finally {
    env.close();
  }
});

test('multiple lists: l opens a chooser, new list is created, [ ] cycle lists, dialogs pass axe', async () => {
  const env = await boot({ 'a.txt': '@ one\n@ two\n' });
  try {
    env.app.action({ op: 'listCreate', value: 'Work' });
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    await waitFor(() => rows().length === 2, 'items');
    key(window, doc.activeElement, 'l');
    await waitFor(() => doc.getElementById('lists-dialog').hasAttribute('open'), 'chooser opens');
    const boxes = () => [...doc.querySelectorAll('#lists-choices input')];
    assert.deepEqual([...doc.querySelectorAll('#lists-choices label')].map((l) => l.textContent), ['My list', 'Work']);
    assert.equal(doc.activeElement, boxes()[0]);

    window.eval(axe.source);
    const results = await window.axe.run(doc.getElementById('lists-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(results.violations.length, 0, results.violations.map((v) => v.id).join());

    boxes()[1].checked = true;
    doc.getElementById('lists-new').value = 'Errands';
    doc.getElementById('lists-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /one is on Work and Errands/.test(live()), 'saved and announced');
    await waitFor(() => /On lists: Work, Errands/.test(rows()[0].textContent), 'meta shows both lists');

    key(window, doc.activeElement, ']');
    await waitFor(() => /^My list/.test(doc.getElementById('list-heading').textContent), 'first list');
    key(window, doc.activeElement, ']');
    await waitFor(() => /^Work/.test(doc.getElementById('list-heading').textContent) && rows().length === 1, 'second list');
    key(window, doc.activeElement, 'L');
    await waitFor(() => /Removed from Work: one/.test(live()), 'quick toggle removes');

    key(window, doc.body, 'M');
    await waitFor(() => doc.getElementById('manage-dialog').hasAttribute('open'), 'manage opens');
    const res2 = await window.axe.run(doc.getElementById('manage-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(res2.violations.length, 0, res2.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join()}`).join('\n'));
    window.close();
  } finally {
    env.close();
  }
});

test('e renames a task and edits its notes; Enter on a note row opens the box at that note; the box passes axe', async () => {
  const env = await boot({ 'a.txt': '@ Future due:2026-12-01\n  Jaws training\n  second note\n@ other\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    window.eval(axe.source);
    await waitFor(() => rows().length === 2, 'tasks');
    key(window, doc.activeElement, 'e');
    await waitFor(() => doc.getElementById('edit-dialog').hasAttribute('open'), 'edit dialog');
    assert.equal(doc.activeElement, doc.getElementById('edit-text'));
    assert.equal(doc.getElementById('edit-text').value, 'Future');
    assert.equal(doc.querySelectorAll('#edit-notes input').length, 2);
    const r = await window.axe.run(doc.getElementById('edit-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join());
    doc.getElementById('edit-text').value = 'Future plans';
    doc.getElementById('edit-note-1').value = 'second note, changed';
    doc.getElementById('edit-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /Renamed to: Future plans\. Note updated/.test(live()) && !doc.getElementById('edit-dialog').hasAttribute('open'), 'saved');
    assert.equal(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), '@ Future plans due:2026-12-01\n  Jaws training\n  second note, changed\n@ other\n');
    await waitFor(() => rows().some((row) => /Future plans/.test(row.textContent)), 'renamed row');

    key(window, doc.activeElement, 'ArrowRight');
    await waitFor(() => rows().length === 4, 'notes shown');
    key(window, doc.activeElement, 'ArrowDown');
    key(window, doc.activeElement, 'ArrowDown');
    key(window, doc.activeElement, 'Enter');
    await waitFor(() => doc.activeElement === doc.getElementById('pn-1'), 'note field in the notes pane');
    await new Promise((r) => setTimeout(r, 300));
    window.close();
  } finally {
    env.close();
  }
});

test('i reads details, shift+i marks important, shift+s shows subtasks even when the view hides them', async () => {
  const env = await boot({ 'a.txt': '@ parent due:2026-12-01\n\t@ child\n\t\t@ grandchild\n@ lone\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    window.eval(axe.source);
    await waitFor(() => rows().length === 4, 'items');
    key(window, rows()[0], 'i');
    await waitFor(() => /^parent\. task\. Open\..*Due .*Has 1 subtask, 2 subtasks counting deeper levels/.test(live()), 'info');
    key(window, rows()[0], 'I');
    await waitFor(() => /Important/i.test(live()) && rows()[0].textContent.includes('Important'), 'important');

    rows()[3].focus();
    await waitFor(() => doc.activeElement === rows()[3], 'lone focused');
    key(window, rows()[3], 'S');
    await waitFor(() => /lone has no subtasks/.test(live()), 'no subtasks');
    assert.ok(!doc.getElementById('sub-dialog').hasAttribute('open'));

    doc.querySelector('[data-nav="view:important"]').click();
    await waitFor(() => rows().length === 1 && /parent/.test(rows()[0].textContent), 'important view shows only the parent');
    key(window, rows()[0], 'S');
    await waitFor(() => doc.getElementById('sub-dialog').hasAttribute('open'), 'subtasks dialog');
    const sub = () => [...doc.querySelectorAll('#sub-tree [role=option]')];
    assert.equal(sub().length, 2);
    assert.equal(sub()[0].textContent.replace(/\s+/g, ' ').trim(), 'child. subtask. Expanded. Open.');
    assert.equal(sub()[1].textContent.replace(/\s+/g, ' ').trim(), 'grandchild. level 2 subtask. Level 2. Open.');
    assert.equal(doc.activeElement, sub()[0]);
    const r = await window.axe.run(doc.getElementById('sub-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join());
    key(window, doc.activeElement, 'ArrowLeft');
    await waitFor(() => sub().length === 1, 'collapsed');
    key(window, doc.activeElement, 'ArrowRight');
    key(window, doc.activeElement, 'ArrowDown');
    assert.equal(sub()[1], doc.activeElement);
    key(window, doc.activeElement, 'i');
    await waitFor(() => /^grandchild\. level 2 subtask/.test(live()), 'sub info');
    key(window, doc.activeElement, 'Escape');
    window.close();
  } finally {
    env.close();
  }
});

test('status symbols, add note, add task with master file, sort and dates dialogs', async () => {
  const env = await boot({ 'a.txt': '@ one\n@ two\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    const submit = (id) => doc.getElementById(id).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    const rules = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    const axeOk = async (id) => {
      const r = await window.axe.run(doc.getElementById(id), rules);
      assert.equal(r.violations.length, 0, `${id}: ${r.violations.map((v) => v.id).join()}`);
    };
    window.eval(axe.source);
    await waitFor(() => rows().length === 2, 'items');

    key(window, doc.activeElement, '>');
    await waitFor(() => doc.getElementById('note-dialog').hasAttribute('open') && /Waiting on others/.test(doc.getElementById('note-title').textContent), 'status note prompt');
    await axeOk('note-dialog');
    submit('note-form');
    await waitFor(() => /one/.test(live()) && /waiting/i.test(live()) && !doc.getElementById('note-dialog').hasAttribute('open'), 'waiting set with blank Enter');
    assert.equal(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), '@> one\n@ two\n');

    key(window, doc.activeElement, '*');
    await waitFor(() => doc.getElementById('note-dialog').hasAttribute('open'), 'important prompt');
    doc.getElementById('note-input').value = 'board asked';
    submit('note-form');
    await waitFor(() => /Note added/.test(live()) && !doc.getElementById('note-dialog').hasAttribute('open'), 'important with note');
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /^@>\* one\n {2}\[2026-11-16\] Important: board asked\n@ two\n$/);

    await waitFor(() => doc.activeElement && doc.activeElement.getAttribute('role') === 'option', 'focus back on the list');
    key(window, doc.activeElement, 's');
    await waitFor(() => doc.getElementById('note-dialog').hasAttribute('open'), 'note dialog');
    await axeOk('note-dialog');
    doc.getElementById('note-input').value = 'called them';
    submit('note-form');
    await waitFor(() => /called them|[Nn]ote/.test(live()) && !doc.getElementById('note-dialog').hasAttribute('open'), 'note saved');
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /\[2026-11-16\] called them/);

    doc.getElementById('note-dialog').removeAttribute('open');
    doc.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'n', code: 'KeyN', bubbles: true, cancelable: true }));
    await waitFor(() => doc.getElementById('newtask-dialog').hasAttribute('open'), 'add task dialog');
    await axeOk('newtask-dialog');
    doc.getElementById('nt-text').value = 'brand new thing';
    submit('newtask-form');
    await waitFor(() => doc.getElementById('master-dialog').hasAttribute('open'), 'master picker');
    await waitFor(() => doc.getElementById('master-folder').options.length === 1, 'folders listed');
    await axeOk('master-dialog');
    doc.getElementById('master-create').click();
    await waitFor(() => doc.getElementById('newtask-dialog').hasAttribute('open') && !doc.getElementById('master-dialog').hasAttribute('open'), 'back to add task');
    doc.getElementById('nt-text').value = 'brand new thing';
    submit('newtask-form');
    await waitFor(() => /brand new thing/.test(fs.existsSync(path.join(env.notes, 'Tasks.txt')) ? fs.readFileSync(path.join(env.notes, 'Tasks.txt'), 'utf8') : ''), 'task written to master');

    doc.getElementById('newtask-dialog').removeAttribute('open');
    await env.app.action({ id: env.app.index.tasks[0].id, op: 'listAdd', list: 'mylist' });
    key(window, doc.body, '-');
    await waitFor(() => /^My list/.test(doc.getElementById('list-heading').textContent) && rows().length > 0, 'my list');
    key(window, rows()[0], 'O');
    await waitFor(() => doc.getElementById('sort-dialog').hasAttribute('open'), 'sort dialog');
    await axeOk('sort-dialog');
    doc.getElementById('sort-dialog').removeAttribute('open');

    key(window, doc.body, '1');
    await waitFor(() => rows().length > 0 && /^All open|open/i.test(doc.getElementById('list-heading').textContent), 'open view');
    key(window, rows()[0], 'd');
    await waitFor(() => doc.getElementById('due-dialog').hasAttribute('open'), 'dates dialog');
    await axeOk('due-dialog');
    doc.getElementById('due-input').value = 'nov 20 2pm';
    doc.getElementById('checkin-input').value = 'nov 18';
    submit('due-form');
    await waitFor(() => /due/.test(live()) && /check in/.test(live()), 'dates saved');
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /due:2026-11-20 14:00/);
    await new Promise((r) => setTimeout(r, 300)); // let the follow-up view reload finish before the window closes
    window.close();
  } finally {
    env.close();
  }
});

test('notes expand under a collapsed task, Delete marks it with $, and Option+n opens a new list', async () => {
  const env = await boot({ 'a.txt': '@ Future\n  Jaws training\n@ old thing\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    await waitFor(() => rows().length === 2, 'tasks');
    assert.match(rows()[0].textContent, /Collapsed\./, 'a task with notes starts collapsed');
    key(window, doc.activeElement, 'ArrowRight');
    assert.equal(rows().length, 3);
    assert.match(rows()[1].textContent, /Jaws training\. note\./);
    key(window, doc.activeElement, 'ArrowLeft');
    key(window, doc.activeElement, 'ArrowDown');
    assert.match(doc.activeElement.textContent, /old thing/);
    key(window, doc.activeElement, 'Delete');
    await waitFor(() => /Deleted: old thing/.test(doc.getElementById('live').textContent), 'deleted');
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /^\$ old thing$/m);
    await waitFor(() => rows().length === 1, 'task gone');

    doc.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'n', code: 'KeyN', altKey: true, bubbles: true, cancelable: true }));
    await waitFor(() => doc.getElementById('manage-dialog').hasAttribute('open'), 'manage dialog');
    assert.equal(doc.activeElement, doc.getElementById('manage-new'));
    await new Promise((r) => setTimeout(r, 300));
    window.close();
  } finally {
    env.close();
  }
});

test('buckets: y opens a bucket chooser that passes axe, hover focuses a choice, saving announces and shows the bucket, G opens the Buckets view', async () => {
  const env = await boot({ 'a.txt': '@ call Bob\n~ Partner network jira:label\n~ DERG work jira:label\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const tree = doc.getElementById('tree');
    const rows = () => [...tree.querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    await waitFor(() => rows().length === 3, 'items');
    key(window, doc.activeElement, 'y');
    await waitFor(() => doc.getElementById('buckets-dialog').hasAttribute('open'), 'chooser opens');
    const boxes = () => [...doc.querySelectorAll('#buckets-choices input')];
    assert.deepEqual([...doc.querySelectorAll('#buckets-choices label')].map((l) => l.textContent), ['Partner network, 0 tasks', 'DERG work, 0 tasks']);
    assert.equal(doc.activeElement, boxes()[0]);
    window.eval(axe.source);
    const results = await window.axe.run(doc.getElementById('buckets-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(results.violations.length, 0, results.violations.map((v) => v.id).join());

    // Moving the mouse over a choice focuses it, so VoiceOver reads it.
    doc.querySelectorAll('#buckets-choices label')[1].dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true }));
    assert.equal(doc.activeElement, boxes()[1]);
    key(window, boxes()[1], 'ArrowUp');
    assert.equal(doc.activeElement, boxes()[0]);
    boxes()[1].checked = true;
    key(window, boxes()[0], 'ArrowDown');
    assert.equal(doc.activeElement, boxes()[1]);
    key(window, boxes()[1], 'Enter');
    await waitFor(() => /Bucket: DERG work\. Task: call Bob/.test(live()), 'saved and announced');
    await waitFor(() => /Bucket: DERG work/.test(rows()[0].textContent), 'meta shows the bucket');
    assert.equal(doc.activeElement, rows()[0]);
    assert.match(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8'), /^@ call Bob goal:derg-work\n~ Partner network jira:label\n~ DERG work jira:label goal:derg-work\n$/);

    key(window, doc.activeElement, 'G');
    await waitFor(() => /^Buckets/.test(doc.getElementById('list-heading').textContent) && rows().length === 3, 'buckets view');
    assert.deepEqual(rows().map((r) => /Level 2\./.test(r.textContent)), [false, false, true]);
    assert.match(rows()[1].textContent, /1 open, 0 done task/);
    window.close();
  } finally {
    env.close();
  }
});

test('Jira sync: shift and j opens a grouped preview that passes axe; Apply sends the chosen items with their signatures', async () => {
  const env = await boot({ 'a.txt': '@ call Bob\n' });
  let sent = null;
  const base = { taskId: 't1', task: 'call Bob', file: 'notes/a.txt', line: 1, raw: '@ call Bob' };
  env.app.syncPreview = async () => ({
    synced: ['notes/a.txt'],
    startedNotes: 1,
    info: [],
    items: [
      { ...base, id: 'A-1:status', key: 'A-1', group: 'conflict', label: 'Status differs (first sync)', choice: 'skip', choices: { file: 'Keep file: to do', jira: 'Take Jira: In Progress' }, sig: 's1' },
      { ...base, id: 'A-1:desc', key: 'A-1', group: 'push', label: 'Description: from the notes', checked: false, sig: 's2' },
      { ...base, taskId: 't2', task: 'new thing', line: 2, id: 'create:t2', key: null, group: 'create', label: 'Create Task in epic A-9, status To Do', checked: true, sig: 's3' },
    ],
  });
  env.app.syncApply = async (body) => { sent = body; return { message: 'Jira sync finished: 1 change sent to Jira.', results: [{ ok: true, text: 'Created A-2: new thing' }] }; };
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const live = () => doc.getElementById('live').textContent;
    await waitFor(() => doc.querySelectorAll('#tree [role=option]').length === 1, 'items');
    key(window, doc.activeElement, 'J');
    await waitFor(() => doc.getElementById('sync-dialog').hasAttribute('open') && !doc.getElementById('sync-form').hidden, 'preview shown');
    const legends = [...doc.querySelectorAll('#sync-sections > fieldset > legend')].map((l) => l.textContent);
    assert.deepEqual(legends, [
      'Conflicts: changed on both sides, or different on the first sync, 1 change. Section 1 of 3',
      'Create in Jira, 1 change. Section 2 of 3',
      'Update Jira, 1 change. Section 3 of 3',
    ]);
    assert.match(doc.getElementById('sync-status').textContent, /^3 changes found: 1 conflict, 1 to create in Jira, 1 to update in Jira\. Files checked: notes\/a\.txt\.$/);
    assert.equal(doc.getElementById('sync-count').textContent, '1 of 3 changes chosen.');
    assert.equal(doc.activeElement.id, 'sy-conflict-1-file');
    assert.equal(doc.getElementById('sync-started').hidden, false);
    window.eval(axe.source);
    const results = await window.axe.run(doc.getElementById('sync-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(results.violations.length, 0, results.violations.map((v) => v.id).join());

    [...doc.querySelectorAll('#sync-sections button')].find((b) => b.textContent === 'Take Jira for all conflicts').click();
    assert.equal(doc.getElementById('sync-count').textContent, '2 of 3 changes chosen.');
    doc.getElementById('sync-apply').click();
    await waitFor(() => sent, 'apply sent');
    assert.deepEqual(sent.choices, {
      'A-1:status': { choice: 'jira', sig: 's1' },
      'A-1:desc': { choice: 'skip', sig: 's2' },
      'create:t2': { choice: 'apply', sig: 's3' },
    });
    await waitFor(() => /Jira sync finished/.test(live()), 'announced');
    assert.equal(doc.getElementById('sync-results').textContent, 'Done: Created A-2: new thing');
    assert.equal(doc.getElementById('sync-form').hidden, true);
    window.close();
  } finally {
    env.close();
  }
});

test('t picks for today, shift+p cycles priority, shift+b opens the blocked-by dialog (passes axe), shift+t and shift+a open the new views', async () => {
  const env = await boot({ 'a.txt': '@ one\n@ two\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const rows = () => [...doc.getElementById('tree').querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    const file = () => fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8');
    await waitFor(() => rows().length === 2, 'items');
    key(window, doc.activeElement, 't');
    await waitFor(() => /picked for today/i.test(live()), 'pick announced');
    assert.match(file(), /^@ one today:2026-11-16\n/);
    key(window, doc.activeElement, 'P');
    await waitFor(() => /Priority high/i.test(live()), 'priority announced');
    await waitFor(() => /High priority/.test(rows()[0].textContent), 'row says High priority');
    assert.match(file(), /^@ one today:2026-11-16 p:high\n/);

    key(window, doc.activeElement, 'B');
    await waitFor(() => doc.getElementById('blockers-dialog').hasAttribute('open'), 'blockers dialog');
    assert.equal(doc.activeElement, doc.getElementById('blockers-filter'));
    assert.deepEqual([...doc.querySelectorAll('#blockers-choices label')].map((l) => l.textContent), ['two, list a, line 2']);
    assert.match(doc.getElementById('blockers-count').textContent, /0 ticked\. Showing 1 of 1/);
    window.eval(axe.source);
    const results = await window.axe.run(doc.getElementById('blockers-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(results.violations.length, 0, results.violations.map((v) => v.id).join());
    const box = doc.querySelector('#blockers-choices input');
    box.checked = true;
    box.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.match(doc.getElementById('blockers-count').textContent, /^1 ticked/);
    doc.getElementById('blockers-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /Blocked by: two/.test(live()), 'blocked announced');
    assert.match(file(), /^@ one today:2026-11-16 p:high after:two\n@ two id:two\n$/);
    await waitFor(() => /Blocked/.test(rows()[0].textContent), 'row says Blocked');

    key(window, doc.activeElement, 'T');
    await waitFor(() => /My Day/.test(doc.getElementById('list-heading').textContent), 'my day');
    key(window, doc.activeElement, 'A');
    await waitFor(() => /Next actions/.test(doc.getElementById('list-heading').textContent), 'next actions');
    window.close();
  } finally {
    env.close();
  }
});

test('Manage lists and New list have a Not actionable checkbox that saves', async () => {
  const env = await boot({ 'a.txt': '@ one\n' });
  try {
    env.app.action({ op: 'listCreate', value: 'Ideas' });
    const { window } = await openPage(env);
    const doc = window.document;
    await waitFor(() => doc.querySelector('[role=option]'), 'items');
    key(window, doc.activeElement, 'M');
    await waitFor(() => doc.getElementById('manage-dialog').hasAttribute('open'), 'manage opens');
    assert.match(doc.querySelector('label[for=manage-notactionable]').textContent, /^Not actionable/);
    const cb = await waitFor(() => doc.getElementById('mna-1'), 'list checkbox');
    assert.match(doc.querySelector('label[for=mna-1]').textContent, /^Not actionable/);
    cb.checked = true;
    [...cb.closest('li').querySelectorAll('button')].find((b) => /^Save file settings for Ideas/.test(b.textContent)).click();
    await waitFor(() => env.app.summary().lists.some((l) => l.notActionable), 'saved');
    window.eval(axe.source);
    const results = await window.axe.run(doc.getElementById('manage-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(results.violations.length, 0, results.violations.map((v) => v.id).join());
    window.close();
  } finally {
    env.close();
  }
});

test('q marks a question, shift+q opens Open questions grouped by person, q again asks for the answer (passes axe) and saves it', async () => {
  const env = await boot({ 'a.txt': '@ which code ask:cory\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const rows = () => [...doc.getElementById('tree').querySelectorAll('[role=option]')];
    const live = () => doc.getElementById('live').textContent;
    const file = () => fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8');
    const submit = (id) => doc.getElementById(id).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    window.eval(axe.source);
    await waitFor(() => rows().length === 1, 'items');

    key(window, doc.activeElement, 'q');
    await waitFor(() => /Marked as a question/.test(live()), 'marked');
    assert.equal(file(), '@? which code ask:cory\n');
    await waitFor(() => /question/.test(rows()[0].textContent) && /ask Cory/.test(rows()[0].textContent), 'row says question and who to ask');

    key(window, doc.activeElement, 'Q');
    await waitFor(() => rows().some((r) => /Cory/.test(r.textContent) && /person/.test(r.textContent)), 'person group');
    const row = rows().find((r) => /which code/.test(r.textContent));
    assert.match(row.textContent, /from a/);
    row.focus();

    key(window, row, 'q');
    await waitFor(() => doc.getElementById('note-dialog').hasAttribute('open'), 'answer dialog');
    assert.equal(doc.getElementById('note-title').textContent, 'Answer the question');
    assert.equal(doc.getElementById('note-label').textContent, 'Answer');
    const r = await window.axe.run(doc.getElementById('note-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join());
    assert.equal(doc.getElementById('note-done').checked, false);
    assert.equal(doc.getElementById('note-done').parentElement.hidden, false);
    doc.getElementById('note-done').checked = true;
    doc.getElementById('note-input').value = 'use 4410';
    submit('note-form');
    await waitFor(() => /Answered and marked done/.test(live()), 'answered');
    assert.equal(file(), '+@ which code ask:cory done:2026-11-16\n  [2026-11-16] Answer: use 4410\n');
  } finally {
    await env.close();
  }
});

test('the Enter menu offers Keep out of Jira and Sync to Jira again (passes axe), and details say why a task is not synced', async () => {
  const env = await boot({ 'a.txt': '@ admin\n\t@ expenses\n' });
  try {
    const { window } = await openPage(env, '/?ui=tree');
    const doc = window.document;
    const rows = () => [...doc.getElementById('tree').querySelectorAll('[role=treeitem]')];
    const live = () => doc.getElementById('live').textContent;
    const file = () => fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8');
    const menuButton = (label) => [...doc.getElementById('actions-dialog').querySelectorAll('button')].find((b) => b.textContent === label);
    window.eval(axe.source);
    await waitFor(() => rows().length === 2, 'items');

    key(window, doc.activeElement, 'Enter');
    await waitFor(() => doc.getElementById('inspector').offsetParent !== null || !doc.getElementById('inspector').hidden, 'inspector');
    doc.getElementById('insp-more').click();
    await waitFor(() => doc.getElementById('actions-dialog').hasAttribute('open'), 'menu');
    const r = await window.axe.run(doc.getElementById('actions-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join());
    menuButton('Keep out of Jira').click();
    await waitFor(() => /Kept out of Jira/.test(live()), 'kept out');
    assert.equal(file(), '@ admin jira:skip\n\t@ expenses\n');

    await waitFor(() => rows().length === 2 && doc.activeElement === rows()[0], 'focus back');
    key(window, rows()[0], 'ArrowDown');
    key(window, doc.activeElement, 'i');
    await waitFor(() => /Not synced to Jira \(jira:skip, inherited from parent: admin\)/.test(live()), 'details');
    await openMenu(window, doc.activeElement, 'menu 2');
    assert.ok(!menuButton('Keep out of Jira') && !menuButton('Sync to Jira again'), 'an inherited skip is changed on the line that holds it');
    doc.getElementById('actions-close').click();
    await waitFor(() => !doc.getElementById('actions-dialog').hasAttribute('open'), 'closed');
    rows()[0].focus();
    await openMenu(window, rows()[0], 'menu 3');
    menuButton('Sync to Jira again').click();
    await waitFor(() => /Syncs to Jira again/.test(live()), 'synced again');
    assert.equal(file(), '@ admin\n\t@ expenses\n');
  } finally {
    await env.close();
  }
});

test('j sends a main task to Jira and back, the Enter menu labels follow, and subtasks are told to use the main task', async () => {
  const env = await boot({ 'a.txt': '@ admin\n\t@ expenses\n' });
  try {
    const { window } = await openPage(env, '/?ui=tree');
    const doc = window.document;
    const rows = () => [...doc.getElementById('tree').querySelectorAll('[role=treeitem]')];
    const live = () => doc.getElementById('live').textContent;
    const file = () => fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8');
    const menuButton = (label) => [...doc.getElementById('actions-dialog').querySelectorAll('button')].find((b) => b.textContent === label);
    await waitFor(() => rows().length === 2, 'items');

    key(window, doc.activeElement, 'Enter');
    await waitFor(() => doc.getElementById('inspector').offsetParent !== null || !doc.getElementById('inspector').hidden, 'inspector');
    doc.getElementById('insp-more').click();
    await waitFor(() => doc.getElementById('actions-dialog').hasAttribute('open'), 'menu');
    assert.ok(menuButton('Send to Jira (j)') && menuButton('Jira: link, status, create'));
    doc.getElementById('actions-close').click();
    await waitFor(() => !doc.getElementById('actions-dialog').hasAttribute('open'), 'closed');
    rows()[0].focus();
    key(window, rows()[0], 'j');
    await waitFor(() => /Will go to Jira: admin/.test(live()), 'will go');
    assert.equal(file(), '@ admin jira:yes\n\t@ expenses\n');

    await waitFor(() => rows().length === 2 && doc.activeElement === rows()[0], 'focus back');
    await openMenu(window, rows()[0], 'menu 2');
    assert.ok(menuButton("Don't send to Jira (j)"));
    doc.getElementById('actions-close').click();
    await waitFor(() => !doc.getElementById('actions-dialog').hasAttribute('open'), 'closed 2');
    rows()[1].focus();
    key(window, rows()[1], 'j');
    await waitFor(() => /Sub-task of admin already/.test(live()), 'subtask refusal');
    assert.equal(file(), '@ admin jira:yes\n\t@ expenses\n');
    rows()[0].focus();
    key(window, rows()[0], 'j');
    await waitFor(() => /Won't go to Jira: admin/.test(live()), "won't go");
    assert.equal(file(), '@ admin\n\t@ expenses\n');
  } finally {
    await env.close();
  }
});

test('first run asks where to save mylist.txt (passes axe) and creates it with jira:skip', async () => {
  const env = await boot({ 'a.txt': '@ admin\n' }, { askMylist: true });
  try {
    const { window } = await openPage(env, '/?ui=tree');
    const doc = window.document;
    const dlg = doc.getElementById('mylist-dialog');
    await waitFor(() => dlg.hasAttribute('open'), 'mylist dialog');
    await waitFor(() => doc.getElementById('mylist-where').options.length === 1, 'folders');
    assert.equal(doc.activeElement, doc.getElementById('mylist-where'));
    window.eval(axe.source);
    const r = await window.axe.run(dlg, { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join());
    doc.getElementById('mylist-save').click();
    await waitFor(() => !dlg.hasAttribute('open'), 'closed');
    await waitFor(() => /mylist\.txt/.test(doc.getElementById('live').textContent), () => `announced: ${doc.getElementById('live').textContent}`);
    assert.equal(fs.readFileSync(path.join(env.notes, 'mylist.txt'), 'utf8'), 'My list jira:skip\n');
    assert.equal(env.app.summary().mylistAsk, false);
  } finally {
    await env.close();
  }
});

test('AI instructions: the header button opens the local file in a box that passes axe; Save writes it outside the notes, Command and Enter saves too', async () => {
  const env = await boot({ 'a.txt': '@ one\n' });
  try {
    const file = path.join(env.app.dir, 'ai-instructions.md');
    const { window } = await openPage(env);
    const doc = window.document;
    const live = () => doc.getElementById('live').textContent;
    window.eval(axe.source);
    await waitFor(() => doc.querySelector('[role=option]'), 'tasks');
    doc.getElementById('ai-btn').click();
    await waitFor(() => doc.getElementById('ai-dialog').hasAttribute('open'), 'ai dialog');
    assert.equal(doc.activeElement, doc.getElementById('ai-text'));
    assert.equal(doc.getElementById('ai-text').value, '');
    assert.equal(doc.getElementById('ai-file').textContent, file);
    await waitFor(() => /No AI instructions yet/.test(live()), 'empty announced');
    const r = await window.axe.run(doc.getElementById('ai-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => v.id).join());

    doc.getElementById('ai-text').value = '# Rules\r\nOne Task per objective.';
    doc.getElementById('ai-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /AI instructions saved/.test(live()) && !doc.getElementById('ai-dialog').hasAttribute('open'), 'saved');
    assert.equal(fs.readFileSync(file, 'utf8'), '# Rules\nOne Task per objective.\n');
    assert.equal(doc.activeElement, doc.getElementById('ai-btn'));
    assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

    doc.getElementById('ai-btn').click();
    await waitFor(() => doc.getElementById('ai-text').value === '# Rules\nOne Task per objective.\n', 'reloaded');
    doc.getElementById('ai-text').value = 'Changed';
    doc.getElementById('ai-text').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    await waitFor(() => fs.readFileSync(file, 'utf8') === 'Changed\n', 'saved with Command and Enter');

    // A path in config.json wins; the API needs the session token like everything else.
    const other = path.join(env.app.dir, 'elsewhere', 'mine.md');
    env.app.config.aiInstructions = other;
    assert.equal((await get(env.port, '/api/ai-instructions')).status, 403);
    const res = JSON.parse((await get(env.port, '/api/ai-instructions', { 'x-plaintasks-token': 'test-token' })).body);
    assert.deepEqual(res, { file: other, exists: false, text: '' });
    window.close();
  } finally {
    env.close();
  }
});

test('the new task box lists every option under headings (passes axe), starts from the current view, and Enter alone still creates with defaults', async () => {
  const env = await boot({ 'a.txt': '@* one\n@ blocker id:blk\n', 'b.txt': '~ Partners jira:label\n' });
  try {
    const { window } = await openPage(env);
    const doc = window.document;
    const rows = () => [...doc.getElementById('tree').querySelectorAll('[role=option]')];
    const submit = (id) => doc.getElementById(id).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    const master = path.join(env.notes, 'a.txt');
    env.app.setMaster({ path: master });
    window.eval(axe.source);
    await waitFor(() => rows().length >= 2, 'items');

    key(window, doc.activeElement, '7');
    await waitFor(() => curView(doc) === 'important', 'important view');
    key(window, doc.activeElement, 'm');
    await waitFor(() => doc.getElementById('newtask-dialog').hasAttribute('open') && doc.getElementById('nt-blockers').children.length === 2 && doc.getElementById('nt-buckets').children.length === 1, 'dialog with choices');
    const heads = [...doc.getElementById('newtask-dialog').querySelectorAll('h3')].map((h) => h.textContent);
    assert.deepEqual(heads, ['Dates', 'Status', 'Priority and Jira', 'List, buckets and blockers', 'Note']);
    assert.equal(doc.getElementById('nt-start').value, 'today');
    assert.equal(doc.getElementById('nt-important').checked, true, 'the important view makes new tasks important');
    assert.equal(doc.getElementById('nt-priority').value, 'medium');
    const r = await window.axe.run(doc.getElementById('newtask-dialog'), { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } });
    assert.equal(r.violations.length, 0, r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`).join('\n'));

    doc.getElementById('nt-text').value = 'plain one';
    submit('newtask-form');
    await waitFor(() => /plain one/.test(fs.readFileSync(master, 'utf8')), 'created');
    assert.match(fs.readFileSync(master, 'utf8'), /^@\* plain one start:2026-11-16\n?$/m);

    key(window, doc.activeElement, '1');
    await waitFor(() => curView(doc) === 'open', 'open view');
    key(window, doc.activeElement, 'm');
    await waitFor(() => doc.getElementById('newtask-dialog').hasAttribute('open') && doc.getElementById('nt-blockers').children.length > 0, 'dialog again');
    assert.equal(doc.getElementById('nt-important').checked, false, 'defaults reset');
    doc.getElementById('nt-text').value = 'everything';
    doc.getElementById('nt-due').value = 'nov 20 2pm';
    doc.getElementById('nt-waiting').value = 'waitingOnOthers';
    doc.getElementById('nt-priority').value = 'high';
    doc.getElementById('nt-jira').value = 'skip';
    doc.getElementById('nt-note').value = 'ping Wayne';
    doc.getElementById('nt-buckets').querySelector('input').checked = true;
    submit('newtask-form');
    await waitFor(() => /everything/.test(fs.readFileSync(master, 'utf8')), 'created with options');
    const text = fs.readFileSync(master, 'utf8');
    assert.match(text, /^@> everything start:2026-11-16 due:2026-11-20 14:00 p:high jira:skip goal:partners$/m);
    assert.match(text, /\[2026-11-16\] ping Wayne/);
  } finally {
    await env.close();
  }
});

test('app layout: sidebar, tabs, details and notes panes pass axe; Enter opens details, edits save, a list scopes the tabs', async () => {
  const env = await boot({ 'a.txt': '@ alpha due:2026-12-01\n\tfirst note\n@ beta\n@ gamma\n' });
  try {
    const created = await env.app.action({ op: 'listCreate', value: { name: 'Clients', folder: 'Work' } });
    const res = await env.app.action({ id: env.app.view({ view: 'open', q: '', showCompleted: false }).items.find((i) => i.text === 'beta').id, op: 'listToggle', list: created.listId });
    const { window } = await openPage(env);
    const doc = window.document;
    const live = () => doc.getElementById('live').textContent;
    const rows = () => [...doc.querySelectorAll('[role=option]')];
    window.eval(axe.source);
    await waitFor(() => rows().length === 3, 'items');

    const opts = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } };
    for (const id of ['sidebar', 'tabs']) {
      const r = await window.axe.run(doc.getElementById(id), opts);
      assert.equal(r.violations.length, 0, `${id}: ${r.violations.map((v) => v.id).join()}`);
    }
    const nav = (k) => doc.querySelector(`[data-nav="${k}"]`);
    assert.equal(nav('all').getAttribute('aria-current'), 'true');
    assert.equal(doc.querySelector('#tabs [aria-current]').dataset.nav, 'open');
    assert.equal(nav('folder:list:Work').getAttribute('aria-expanded'), 'true');
    nav('folder:list:Work').click();
    assert.equal(nav('folder:list:Work').getAttribute('aria-expanded'), 'false');
    nav('folder:list:Work').click();

    nav(`list:${created.listId}`).click();
    await waitFor(() => rows().length === 1 && /beta/.test(rows()[0].textContent), 'list scope');
    assert.equal(nav(`list:${created.listId}`).getAttribute('aria-current'), 'true');
    assert.match(doc.querySelector('[data-nav="open"]').textContent, /Open \(1\)/);
    nav('all').click();
    await waitFor(() => rows().length === 3, 'all tasks again');

    key(window, rows()[0], 'Enter');
    await waitFor(() => !doc.getElementById('inspector').hidden && doc.activeElement === doc.getElementById('insp-text'), 'details');
    assert.equal(doc.getElementById('insp-text').value, 'alpha');
    assert.equal(doc.getElementById('insp-due').value, '2026-12-01');
    await waitFor(() => !doc.getElementById('notes-pane').hidden && doc.getElementById('pn-0').value === 'first note', 'notes pane');
    for (const id of ['inspector', 'notes-pane']) {
      const r = await window.axe.run(doc.getElementById(id), opts);
      assert.equal(r.violations.length, 0, `${id}: ${r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`).join('\n')}`);
    }

    doc.getElementById('insp-text').value = 'alpha renamed';
    doc.getElementById('insp-text').dispatchEvent(new window.Event('change', { bubbles: true }));
    await waitFor(() => /^@ alpha renamed/m.test(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8')), 'renamed in file');
    doc.getElementById('insp-important').click();
    await waitFor(() => /^@\* alpha renamed/m.test(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8')), 'important in file');

    doc.getElementById('notes-new').value = 'second note';
    doc.getElementById('notes-add').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => /second note/.test(fs.readFileSync(path.join(env.notes, 'a.txt'), 'utf8')), 'note added');
    assert.ok(live());
    window.close();
  } finally {
    await env.close();
  }
});

// ---- files changing under an open window, and lost focus ----

/** Rewrites a file as another program would, tells the page, and waits until its reload has been drawn. */
async function editElsewhere(env, win, name, body) {
  fs.writeFileSync(path.join(env.notes, name), body);
  env.app.index.refresh(new Date(2026, 10, 16, 9));
  win.fileChanged();
  await new Promise((r) => { setTimeout(r, 600); });
}
const rowOf = (doc, text) => [...doc.querySelectorAll('#tree [data-id]')].find((r) => r.querySelector('.text').textContent === `${text}. `);
async function openOn(t, files, text) {
  const env = await boot(files);
  t.after(() => env.close());
  const dom = await openPage(env);
  const win = dom.window;
  t.after(() => win.close());
  const doc = win.document;
  await waitFor(() => rowOf(doc, text), `row ${text}`);
  rowOf(doc, text).focus();
  return { env, win, doc, read: (f) => fs.readFileSync(path.join(env.notes, f), 'utf8') };
}

test('a line added above by another program leaves you on the same task', async (t) => {
  const { env, win, doc } = await openOn(t, { 'a.txt': '@ one\n@ two\n@ three\n' }, 'two');
  await editElsewhere(env, win, 'a.txt', '@ new\n@ one\n@ two\n@ three\n');
  assert.ok(rowOf(doc, 'new'), 'the list was updated');
  assert.equal(doc.activeElement, rowOf(doc, 'two'));
});

test('a list that was empty shows a task added by another program', async (t) => {
  const { env, win, doc } = await openOn(t, { 'a.txt': '@ one\n' }, 'one');
  await editElsewhere(env, win, 'a.txt', '\n');
  assert.equal(doc.querySelectorAll('#tree [data-id]').length, 0);
  await editElsewhere(env, win, 'a.txt', '@ back again\n');
  assert.ok(rowOf(doc, 'back again'));
});

test('a reload that changes nothing keeps the focused row, so it is not read out again', async (t) => {
  const { env, win, doc } = await openOn(t, { 'a.txt': '@ one\n@ two\n' }, 'two');
  const row = rowOf(doc, 'two');
  await editElsewhere(env, win, 'a.txt', '@ one\n@ two\n');
  assert.equal(rowOf(doc, 'two'), row, 'same element');
  assert.equal(doc.activeElement, row);
});

test('r keeps focus in the list', async (t) => {
  const { win, doc } = await openOn(t, { 'a.txt': '@ one\n@ two\n' }, 'two');
  key(win, doc.activeElement, 'r');
  await waitFor(() => /List refreshed/.test(doc.getElementById('live').textContent), 'refreshed');
  assert.equal(doc.activeElement, rowOf(doc, 'two'));
});

test('the date box changes the task it was opened for, or nothing, when the file changes meanwhile', async (t) => {
  const { env, win, doc, read } = await openOn(t, { 'a.txt': '@ one\n@ two\n@ three\n' }, 'two');
  key(win, doc.activeElement, 'd');
  await waitFor(() => doc.getElementById('due-dialog').open, 'date box');
  await editElsewhere(env, win, 'a.txt', '@ one\n+ two\n@ three\n');
  doc.getElementById('due-input').value = '2026-12-01';
  doc.getElementById('due-form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
  await waitFor(() => doc.getElementById('due-error').textContent, 'error in the box');
  assert.equal(read('a.txt'), '@ one\n+ two\n@ three\n');
  doc.getElementById('due-cancel').click();
  assert.ok(doc.getElementById('tree').contains(doc.activeElement), 'focus returns to the list although that row is gone');
});

test('a name being typed in the details panel is not saved onto another task', async (t) => {
  const { env, win, doc, read } = await openOn(t, { 'a.txt': '@ one\n@ two\n@ three\n' }, 'two');
  key(win, doc.activeElement, 'Enter');
  const input = doc.getElementById('insp-text');
  await waitFor(() => doc.activeElement === input, 'name field');
  input.value = 'two changed';
  await editElsewhere(env, win, 'a.txt', '@ one\n+ two\n@ three\n');
  await waitFor(() => /two changed/.test(doc.getElementById('alert').textContent), 'a message with what was typed');
  key(win, input, 'Enter');
  await new Promise((r) => { setTimeout(r, 200); });
  assert.equal(read('a.txt'), '@ one\n+ two\n@ three\n');
});

test('a name being typed in the details panel survives a new date on the same task', async (t) => {
  const { env, win, doc, read } = await openOn(t, { 'a.txt': '@ one\n@ two\n' }, 'two');
  key(win, doc.activeElement, 'Enter');
  const input = doc.getElementById('insp-text');
  await waitFor(() => doc.activeElement === input, 'name field');
  input.value = 'two changed';
  await editElsewhere(env, win, 'a.txt', '@ one\n@ two due:2026-12-01\n');
  key(win, input, 'Enter');
  await waitFor(() => /two changed/.test(read('a.txt')), 'saved');
  assert.equal(read('a.txt'), '@ one\n@ two changed due:2026-12-01\n');
});

test('moving from the task name to a note field keeps the note text in the field', async (t) => {
  const { win, doc, read } = await openOn(t, { 'a.txt': '@ one\n\tfirst note\n' }, 'one');
  key(win, doc.activeElement, 'Enter');
  const input = doc.getElementById('insp-text');
  await waitFor(() => doc.activeElement === input && doc.getElementById('pn-0'), 'both panels');
  input.value = 'one renamed';
  input.dispatchEvent(new win.Event('change', { bubbles: true }));
  doc.getElementById('pn-0').focus();
  await waitFor(() => /renamed/.test(read('a.txt')) && rowOf(doc, 'one renamed'), 'renamed');
  assert.equal(doc.activeElement.id, 'pn-0');
  assert.equal(doc.activeElement.value, 'first note');
});

test('the new task box says how many tasks it could wait for', async (t) => {
  const { win, doc } = await openOn(t, { 'a.txt': '@ one\n@ two\n' }, 'two');
  key(win, doc.activeElement, 'm');
  await waitFor(() => doc.querySelectorAll('#nt-blockers input').length === 2, 'choices');
  assert.equal(doc.getElementById('nt-blockers-count').textContent, '0 ticked. Showing 2 of 2 tasks.');
});

test('Enter straight after typing uses the whole text, not matches for the first part of it', async (t) => {
  const { env, win, doc, read } = await openOn(t, { 'a.txt': '@ call Sam\n@ two\n' }, 'two');
  env.app.setMaster({ path: path.join(env.notes, 'a.txt') });
  key(win, doc.activeElement, 'n');
  await waitFor(() => doc.getElementById('newtask-dialog').open, 'box');
  const input = doc.getElementById('nt-text');
  input.value = 'call';
  input.dispatchEvent(new win.Event('input'));
  await waitFor(() => doc.getElementById('nt-results').options.length === 2, 'a match');
  input.value = 'call the plumber';
  input.dispatchEvent(new win.Event('input'));
  doc.getElementById('nt-list').value = 'mylist';
  doc.getElementById('newtask-form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
  await waitFor(() => !doc.getElementById('newtask-dialog').open, 'closed');
  assert.match(read('a.txt'), /@ call the plumber/);
});
