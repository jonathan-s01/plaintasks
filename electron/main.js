'use strict';

const { app, BrowserWindow, Menu, Tray, nativeImage, nativeTheme, shell, screen } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { App } = require('../src/app');
const { createServer } = require('../src/server');
const { configDir, sessionToken } = require('../src/config');
const { listenWithFallback, writePortFile } = require('./listen');

app.setName('plaintasks');

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

const PREFERRED_PORT = Number(process.env.PLAINTASKS_PORT || 4747);
const BUILD = path.join(__dirname, '..', 'build');
const DEV = !app.isPackaged;

let core = null;
let server = null;
let baseUrl = '';
let win = null;
let tray = null;
let quitting = false;

// ---- window ----

const stateFile = () => path.join(app.getPath('userData'), 'window.json');

function loadBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const visible = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return b.x < a.x + a.width - 50 && b.x + b.width > a.x + 50 && b.y < a.y + a.height - 50 && b.y + b.height > a.y;
    });
    if (visible && b.width >= 400 && b.height >= 300) return b;
    return { width: b.width, height: b.height };
  } catch {
    return { width: 1100, height: 800 };
  }
}

function saveBounds() {
  if (!win || win.isDestroyed() || win.isFullScreen() || win.isMinimized()) return;
  try {
    fs.writeFileSync(stateFile(), JSON.stringify(win.getNormalBounds()));
  } catch {
    /* losing window position is harmless */
  }
}

const startUrl = () => `${baseUrl}/${core.config.folders.length ? '' : 'setup'}`;

function createWindow({ show = true } = {}) {
  win = new BrowserWindow({
    ...loadBounds(),
    minWidth: 420,
    minHeight: 320,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    title: 'plaintasks',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true, devTools: DEV },
  });
  win.once('ready-to-show', () => {
    if (show) win.show();
  });
  win.loadURL(startUrl());

  // The page is the local server; everything else opens in the default browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== new URL(baseUrl).origin) {
      e.preventDefault();
      openExternal(url);
    }
  });
  win.webContents.on('context-menu', (_e, params) => {
    if (!params.isEditable && !params.selectionText) return;
    Menu.buildFromTemplate([
      ...params.dictionarySuggestions.map((s) => ({ label: s, click: () => win.webContents.replaceMisspelling(s) })),
      ...(params.dictionarySuggestions.length ? [{ type: 'separator' }] : []),
      ...(params.isEditable ? [{ role: 'cut' }] : []),
      { role: 'copy' },
      ...(params.isEditable ? [{ role: 'paste' }] : []),
      { role: 'selectAll' },
    ]).popup();
  });

  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  // Closing the window keeps the app (and the agent API) running in the menu bar. Quit with Command-Q.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide());
      win.setFullScreen(false);
    } else win.hide();
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  else {
    if (win.isMinimized()) win.restore();
    win.show();
  }
  win.focus();
}

function openExternal(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

// ---- driving the page from native menus ----

const run = (js) => {
  showWindow();
  const wc = win.webContents;
  if (wc.isLoading()) wc.once('did-finish-load', () => wc.executeJavaScript(js));
  else wc.executeJavaScript(js);
};

const goHome = () => `if (location.pathname !== '/') location.href = '/';`;

/** Press a key as if typed on whatever has focus, so the page's own shortcuts do the work. */
const press = (key, extra = {}) => {
  const init = JSON.stringify({ key, bubbles: true, cancelable: true, ...extra });
  run(`${goHome()} (function go(n){
    if (document.querySelector('dialog[open]')) return;
    var t = document.getElementById('tree');
    var el = t && t.offsetParent ? t : document.getElementById('empty') || document.body;
    if (!t && n < 40) return setTimeout(function(){ go(n + 1); }, 50);
    el.dispatchEvent(new KeyboardEvent('keydown', ${init}));
  })(0);`);
};
const click = (id) => run(`${goHome()} (function t(){ var b = document.getElementById(${JSON.stringify(id)}); if (b) b.click(); else setTimeout(t, 50); })();`);

const VIEWS = [
  ['All open tasks', '1'], ['Tasks by file', '2'], ['Tasks by group', '3'], ['Schedule', '4'], ['Waiting on me', '5'],
  ['Waiting on others', '6'], ['Important', '7'], ['In progress', '8'], ['Completed', '9'], ['Triage', '0'],
];
const MORE_VIEWS = [
  ['My list', '-'], ['All lists', '='], ['My Day', 'T'], ['Next actions', 'A'], ['Buckets', 'G'], ['Open questions', 'Q'], ['Recently added', 'D'],
];

function buildMenu() {
  const viewItem = ([label, key]) => ({ label, click: () => press(key) });
  const numbered = ([label, key]) => ({ label, accelerator: `Command+${key}`, click: () => press(key) });
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Command+,', click: () => run(`location.href = '/setup';`) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'New Task…', accelerator: 'Command+N', click: () => press('m') },
        { label: 'New List…', accelerator: 'Command+Shift+N', click: () => run(`${goHome()} document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN', altKey: true, bubbles: true, cancelable: true }));`) },
        { label: 'Find or Add Task…', accelerator: 'Command+Option+N', click: () => press('n') },
        { type: 'separator' },
        { label: 'Sync with Jira…', accelerator: 'Command+J', click: () => click('sync-btn') },
        { label: 'Manage Lists…', click: () => click('manage-btn') },
        { label: 'AI Instructions…', click: () => click('ai-btn') },
        { type: 'separator' },
        { label: 'Rescan Files', accelerator: 'Command+R', click: () => press('r') },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo Text Edit', role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Undo Last Task Change', accelerator: 'Command+Option+Z', click: () => press('u') },
        { type: 'separator' },
        { label: 'Find Tasks', accelerator: 'Command+F', click: () => press('/') },
      ],
    },
    {
      label: 'View',
      submenu: [
        ...VIEWS.map(numbered),
        { type: 'separator' },
        ...MORE_VIEWS.map(viewItem),
        { type: 'separator' },
        { label: 'Show or Hide Completed', accelerator: 'Command+Shift+H', click: () => click('toggle-completed') },
        { type: 'separator' },
        { label: 'Show or Hide Sidebar', accelerator: 'Command+Option+S', click: () => click('toggle-sidebar') },
        { label: 'Show or Hide Details', accelerator: 'Command+Option+I', click: () => click('toggle-inspector') },
        { label: 'Show or Hide Notes', accelerator: 'Command+Option+B', click: () => click('toggle-notes') },
        { type: 'separator' },
        { role: 'resetZoom', accelerator: 'Command+Option+0' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(DEV ? [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }] : []),
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [{ label: 'Keyboard Shortcuts', accelerator: 'Command+/', click: () => click('help-btn') }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- menu bar item ----

function buildTray() {
  const icon = nativeImage.createFromPath(path.join(BUILD, 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('plaintasks');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Show plaintasks', click: showWindow },
    { label: 'New Task…', click: () => press('m') },
    { type: 'separator' },
    {
      label: 'Open at Login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, openAsHidden: true }),
    },
    { type: 'separator' },
    { label: 'Quit plaintasks', click: () => app.quit() },
  ]);
  tray.on('click', showWindow);
  tray.on('right-click', () => tray.popUpContextMenu(menu()));
  tray.setContextMenu(menu());
}

// ---- lifecycle ----

async function start() {
  const dir = configDir();
  core = new App();
  server = createServer(core, { token: sessionToken(dir) });
  const port = await listenWithFallback(server, PREFERRED_PORT);
  baseUrl = `http://localhost:${port}`;
  writePortFile(dir, port);
  core.start();

  buildMenu();
  buildTray();
  if (app.dock && fs.existsSync(path.join(BUILD, 'icon.png'))) app.dock.setIcon(path.join(BUILD, 'icon.png'));
  createWindow({ show: !app.getLoginItemSettings().wasOpenedAtLogin });
}

app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('before-quit', () => {
  quitting = true;
});
app.on('will-quit', () => {
  try {
    core.stop();
    server.close();
    fs.rmSync(path.join(configDir(), 'port'), { force: true });
  } catch {
    /* already stopped */
  }
});
// The app lives in the menu bar after its window closes, so this is never the exit path.
app.on('window-all-closed', () => {});

app.whenReady().then(start).catch((err) => {
  console.error(err);
  app.exit(1);
});
