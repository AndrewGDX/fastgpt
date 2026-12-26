import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const CHAT = 'https://chatgpt.com/?temporary-chat=true';
const url = file => 'chrome-extension://test/' + file;
const event = () => ({ addListener(listener) { this.fire = listener; } });

async function setup({ ignoreMinimize = 0 } = {}) {
  const timers = new Map();
  const data = { target: 2 };
  const tabs = new Map();
  const wins = new Map([[1, { id: 1, focused: true }]]);
  let seq = 10;
  const get = id => {
    assert(tabs.has(id));
    return structuredClone(tabs.get(id));
  };
  function add(windowId, url, active = false) {
    const id = seq++;
    tabs.set(id, { id, windowId, url, active, status: 'complete' });
    return get(id);
  }
  const inWindow = windowId => [...tabs.values()].filter(t => t.windowId === windowId);
  const getWin = id => ({ ...wins.get(id), tabs: structuredClone(inWindow(id)) });
  add(1, 'https://example.com/', true);
  const chrome = {
    storage: {
      local: { get: async () => ({ target: data.target, trustedId: data.trustedId }) },
      session: {
        get: async key => structuredClone({ [key]: data[key] }),
        set: async values => Object.assign(data, structuredClone(values))
      },
      onChanged: event()
    },
    runtime: {
      id: 'test', getURL: url, onInstalled: event(), onStartup: event(), onMessage: event(), onMessageExternal: event(),
      getContexts: async filter => [...tabs.values()]
        .filter(t => filter.documentUrls.includes(t.url))
        .map(t => ({ windowId: t.windowId, tabId: t.id }))
    },
    commands: { onCommand: event() },
    alarms: { onAlarm: event(), clear: async () => {}, create: async () => {} },
    tabs: {
      get: async id => get(id),
      query: async o => getWin(o.windowId).tabs,
      create: async o => add(o.windowId, o.url, o.active),
      move: async (id, o) => {
        tabs.get(id).windowId = o.windowId;
        return get(id);
      },
      update: async (id, o) => {
        if (o.active) for (const t of inWindow(get(id).windowId)) t.active = false;
        Object.assign(tabs.get(id), o);
        return get(id);
      },
      remove: async id => tabs.delete(id),
      reload: async id => { tabs.get(id).discarded = false; },
      sendMessage: async (id, msg) => msg.type === 'check-ready' ? (get(id).dirty ? 'occupied' : 'ready') : undefined,
      onUpdated: event(), onActivated: event(), onDetached: event(), onRemoved: event()
    },
    windows: {
      get: async id => getWin(id),
      getAll: async () => [...wins.values()],
      create: async o => {
        const id = seq++;
        const state = o.state === 'minimized' && ignoreMinimize > 0 ? 'normal' : o.state;
        wins.set(id, { id, state, focused: o.focused });
        if (o.tabId != null) tabs.get(o.tabId).windowId = id;
        else add(id, o.url, true);
        return getWin(id);
      },
      update: async (id, o) => {
        if (o.state === 'minimized' && ignoreMinimize > 0) {
          ignoreMinimize--;
          return getWin(id);
        }
        return Object.assign(wins.get(id), o);
      },
      onRemoved: event()
    }
  };
  const ctx = vm.createContext({ chrome, console, URL, clearTimeout, setInterval, clearInterval,
    setTimeout(callback, delay) {
      if (delay === 300 || delay === 1200) return timers.set(delay, callback);
      return setTimeout(callback, delay);
    }
  });
  const run = code => vm.runInContext(code, ctx);
  run(read('background.js'));
  await run('boot()');
  return { chrome, run, data, tabs, wins, timers, inWindow, add, ids: [...data.pool.ids] };
}

test('rapid commands deliver independent tabs and refill in place', async () => {
  const { chrome, data, ids, inWindow, run } = await setup();
  const press = () => chrome.commands.onCommand.fire('open-temporary-chat', { windowId: 1 });
  press();
  press();
  await run('queue');
  await run('queue');
  const chats = inWindow(1).slice(1);
  assert.deepEqual(chats.map(t => t.id), ids);
  assert(chats[1].active && chats.every(t => t.autoDiscardable));
  assert.equal(data.pool.ids.length, 2);
  assert(inWindow(data.pool.windowId).slice(1).every(t => !t.active && !t.autoDiscardable));
});

test('only the source window gets a tab, even if another is focused', async () => {
  const { run, wins, inWindow } = await setup();
  wins.set(3, { id: 3 });
  await run('openChat({ windowId: 3 })');
  assert.equal(inWindow(3).length, 1);
  assert.equal(inWindow(1).length, 1);
  await assert.rejects(run('openChat({ incognito: true })'));
});

test('a new normal window uses the ready tab directly', async () => {
  const { run, wins, tabs, ids, inWindow } = await setup();
  wins.delete(1);
  await run('openChat()');
  const win = tabs.get(ids[0]).windowId;
  assert(wins.get(win).focused);
  assert.equal(inWindow(win).length, 1);
});

test('unsafe or unavailable tabs cause exactly one fresh open', async () => {
  for (const unsafe of [
    { discarded: true }, { pendingUrl: 'https://chatgpt.com/c/other' },
    { url: CHAT + '&q=test' }, { url: CHAT + '#fragment' }, { url: 'https://chatgpt.com/', pendingUrl: CHAT },
    { pinned: true }, { active: true }, { incognito: true }
  ]) {
    const { tabs, ids, run, inWindow } = await setup();
    for (const id of ids) Object.assign(tabs.get(id), unsafe);
    await run('openChat()');
    assert.equal(inWindow(1).length, 2);
    assert.equal(inWindow(1)[1].url, CHAT);
    assert(!ids.includes(inWindow(1)[1].id));
  }
});

test('a reported draft and a redirected tab cannot supply a chat', async () => {
  const { chrome, tabs, ids, run, inWindow } = await setup();
  chrome.runtime.onMessage.fire({ type: 'composer', state: 'occupied' },
    { id: 'test', frameId: 0, url: CHAT, tab: tabs.get(ids[0]) }, () => {});
  await run('queue');
  tabs.get(ids[1]).url = 'https://chatgpt.com/';
  await run('openChat()');
  assert.equal(inWindow(1).length, 2);
  assert(!ids.includes(inWindow(1)[1].id));
});

test('preloads move immediately at every load stage, even before first commit', async () => {
  for (const partial of [
    { status: 'loading', url: '', pendingUrl: CHAT },
    { status: 'loading', url: 'about:blank', pendingUrl: CHAT },
    { status: 'loading', url: undefined, pendingUrl: CHAT },
    { status: 'loading', url: CHAT }, { frozen: true }, { status: 'complete' }
  ]) {
    const { chrome, tabs, ids, run, inWindow } = await setup();
    for (const id of ids) Object.assign(tabs.get(id), partial);
    let checks = 0;
    chrome.tabs.sendMessage = async (_, msg) => {
      if (msg.type === 'check-ready') checks++;
      return new Promise(() => {});
    };
    assert.equal((await run('status()')).stages.length, 2);
    await run('openChat()');
    assert.equal(checks, 0);
    assert.deepEqual(inWindow(1).slice(1).map(t => t.id), [ids[0]]);
    assert.equal(inWindow(1)[1].status, partial.status || 'complete');
  }
});

test('choose ready then loaded then partially loaded in a burst', async () => {
  const { chrome, tabs, ids, data, run, inWindow } = await setup();
  const moved = [];
  const move = chrome.tabs.move;
  chrome.tabs.move = async (id, options) => {
    moved.push(id);
    return move(id, options);
  };
  data.target = 3;
  await run('maintain()');
  const third = data.pool.ids[2];
  tabs.get(ids[0]).status = 'loading';
  data.pool.reports[ids[1]] = 'waiting';
  data.pool.reports[third] = 'ready';
  await Promise.all([run('request()'), run('request()'), run('request()')]);
  await run('queue');
  assert.deepEqual(moved, [third, ids[1], ids[0]]);
  assert.equal(inWindow(1).length, 4);
  assert.equal(data.pool.ids.length, 3);
});

test('a rejected move after detachment never opens a duplicate', async () => {
  const { chrome, run, inWindow, ids } = await setup();
  const move = chrome.tabs.move;
  chrome.tabs.move = async (...args) => {
    await move(...args);
    throw Error('Detached');
  };
  await run('openChat()');
  assert.equal(inWindow(1).length, 2);
  assert.equal(inWindow(1)[1].id, ids[0]);
});

test('disabling preloads preserves drafts and unrelated tabs', async () => {
  const { tabs, data, ids, add, run } = await setup();
  const unrelated = add(data.pool.windowId, CHAT);
  tabs.get(ids[1]).dirty = true;
  data.target = 0;
  await run('maintain()');
  assert(!tabs.has(ids[0]));
  data.pool.cleanupUntil = Date.now() - 1;
  await run('maintain()');
  assert(tabs.get(ids[1]).autoDiscardable);
  assert(tabs.has(unrelated.id));
  assert.equal(data.pool, null);
});

test('turning off during load waits for an empty composer before cleanup', async () => {
  const { tabs, data, ids, run } = await setup();
  data.target = 0;
  tabs.get(ids[0]).status = 'loading';
  await run('maintain()');
  assert(tabs.has(ids[0]));
  assert.equal((await run('status()')).stages.filter(state => state === 'ready').length, 0);
  tabs.get(ids[0]).status = 'complete';
  await run('maintain()');
  assert(!tabs.has(ids[0]));
  assert.equal(data.pool, null);
});

test('manually used tabs stay released, redirects do not multiply', async () => {
  const { chrome, data, ids, run, tabs } = await setup();
  chrome.tabs.onActivated.fire({ tabId: ids[0] });
  await run('queue');
  assert(!data.pool.ids.includes(ids[0]));
  assert(tabs.get(ids[0]).autoDiscardable);
  const count = tabs.size;
  for (const id of data.pool.ids) tabs.get(id).url = 'https://chatgpt.com/auth/login';
  await run('maintain()');
  await run('maintain()');
  assert.equal(tabs.size, count);
});

test('a web page cannot trigger an open via popup messages', async () => {
  const { chrome } = await setup();
  assert.equal(chrome.runtime.onMessage.fire({ type: 'open' }, { id: 'test', url: CHAT }), false);
});

test('composer accepts an empty editor without layout boxes and rejects drafts, messages and visible tabs', () => {
  const editor = { tagName: 'DIV', isContentEditable: true, textContent: '',
    getClientRects: () => [], closest: () => null, querySelector: () => null };
  const document = { hidden: true, querySelector: () => null, getElementById: () => editor, addEventListener() {} };
  const onMessage = event();
  vm.runInNewContext(read('content.js'), {
    chrome: { runtime: { id: 'test', onMessage } }, document, location: { href: CHAT }
  });
  const check = () => {
    let result;
    onMessage.fire({ type: 'check-ready' }, { id: 'test' }, value => { result = value; });
    return result;
  };
  assert.equal(check(), 'editor');
  editor.textContent = 'draft';
  assert.equal(check(), 'occupied');
  editor.textContent = '';
  document.hidden = false;
  assert.equal(check(), 'visible');
  document.hidden = true;
  document.querySelector = () => ({});
  assert.equal(check(), 'occupied');
});

test('popup shows the actual binding, saves limits and opens Brave settings', async () => {
  const ui = {};
  for (const [, id] of read('popup.html').matchAll(/id="([^"]+)"/g)) {
    ui[id] = { replaceChildren(...children) { this.children = children; }, setAttribute() {} };
  }
  let target = 3;
  let settings;
  let opened = 0;
  const chrome = {
    commands: { getAll: async () => [{ name: 'open-temporary-chat', shortcut: '⌥T' }] },
    tabs: { create: async o => { settings = o.url; } },
    storage: { local: {
      get: async () => ({}),
      set: async o => { if (o.target !== undefined) target = o.target; },
      remove: async () => {}
    } },
    runtime: { sendMessage: async ({ type }) => {
      if (type === 'open') opened++;
      return { ok: true, value: { target, stages: ['loading', 'editor', 'ready'].slice(0, target) } };
    } }
  };
  vm.runInNewContext(read('popup.js'), {
    document: { getElementById: id => ui[id], createElement: () => ({ setAttribute() {} }) }, chrome, setInterval() {}, window: { close() {} }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.keys.textContent, '⌥T');
  assert(ui.disconnect.disabled);
  ui.trusted.value = 'invalid';
  await ui.connect.onclick();
  assert(ui.disconnect.disabled);
  ui.trusted.value = 'a'.repeat(32);
  await ui.connect.onclick();
  assert(ui.connect.disabled && !ui.disconnect.disabled);
  await ui.disconnect.onclick();
  assert(!ui.connect.disabled && ui.disconnect.disabled);
  assert.deepEqual(ui.status.children.map(dot => dot.className), ['dot red', 'dot yellow', 'dot green']);
  assert.match(ui.status.children[2].title, /Ready to type/);
  for (let i = 0; i < 3; i++) await ui.less.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.status.children.length, 0);
  assert.equal(target, 0);
  assert(ui.less.disabled);
  for (let i = 0; i < 5; i++) await ui.more.onclick();
  assert.equal(target, 5);
  assert(ui.more.disabled);
  await ui.shortcut.onclick();
  assert.equal(settings, 'chrome://extensions/shortcuts');
  await ui.open.onclick();
  assert.equal(opened, 1);
});

test('manifest, permission scope and icon dimensions', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const command = manifest.commands['open-temporary-chat'];
  assert(!command.global);
  assert.equal(command.suggested_key.mac, 'Option+T');
  assert.deepEqual(manifest.permissions, ['storage', 'alarms']);
  assert.deepEqual(manifest.host_permissions, ['https://chatgpt.com/*']);
  assert.equal(manifest.incognito, 'not_allowed');
  for (const [size, path] of Object.entries(manifest.icons)) {
    const png = readFileSync(new URL(path, import.meta.url));
    assert.equal(png.readUInt32BE(16), Number(size));
    assert.equal(png.readUInt32BE(20), Number(size));
  }
});

// DOM stand-ins for the toolbar stages. The arrow remains disabled for
// an empty prompt, including after the effort label replaces its skeleton.
function mockComposer() {
  const control = textContent => ({
    textContent, childElementCount: 0, contains: () => false, matches: () => false,
    closest: () => null, checkVisibility: () => true
  });
  const effort = control('');
  const mic = { ...control(''), disabled: true };
  const arrow = { ...control(''), disabled: true, color: 'gray' };
  const form = {
    querySelector: selector => selector.includes('dictat') ? mic : arrow,
    querySelectorAll: () => [effort, mic, arrow]
  };
  const editor = {
    tagName: 'DIV', textContent: '', isContentEditable: true,
    closest: selector => selector.includes('form') ? form : null,
    contains: () => false, querySelector: () => null
  };
  return { effort, mic, arrow, editor };
}

test('reserve watcher verifies a minimized composer, invalidates drafts, and delivers after freeze', async () => {
  const { chrome, data, ids, tabs, run, inWindow } = await setup();
  const [id, other] = ids;
  const tab = tabs.get(id);
  tab.url = 'https://chatgpt.com/?model=auto&temporary-chat=true';
  tabs.get(other).dirty = true;
  const { editor, effort, mic, arrow } = mockComposer();
  const document = {
    hidden: true, getElementById: () => null,
    querySelector: selector => selector.includes('[role="textbox"]') ? editor : null,
    addEventListener(type, listener) {
      if (type === 'transitionend') transitionEnd = listener;
    },
    removeEventListener(type) {
      if (type === 'transitionend') transitionEnd = null;
    }
  };
  let mutate, disconnected = false, transitionEnd;
  const onMessage = event();
  const sender = { id: 'test', frameId: 0, url: tab.url, tab };
  const sendMessage = async msg => {
    assert.deepEqual(Object.keys(msg).sort(), ['state', 'type']);
    chrome.runtime.onMessage.fire(msg, sender, () => {});
  };
  vm.runInNewContext(read('content.js'), {
    document, window: { addEventListener() {}, removeEventListener() {} },
    chrome: { runtime: { id: 'test', onMessage, sendMessage } },
    MutationObserver: class {
      constructor(callback) { mutate = callback; }
      observe() {}
      disconnect() { disconnected = true; }
    }
  });
  chrome.tabs.sendMessage = async (target, message) => {
    if (target !== id) return 'occupied';
    let result;
    onMessage.fire(message, { id: 'test' }, value => { result = value; });
    return result;
  };
  chrome.tabs.onUpdated.fire(id, { status: 'complete' });
  await run('queue');
  await run('queue');
  assert.equal(data.pool.reports[id], 'editor');
  arrow.color = 'blue';
  mutate();
  await run('queue');
  assert.equal(data.pool.reports[id], 'editor');
  effort.textContent = 'High';
  mic.disabled = false;
  transitionEnd();
  assert(arrow.disabled);
  await run('queue');
  assert.equal(data.pool.reports[id], 'ready');
  editor.textContent = 'private draft';
  mutate();
  await run('queue');
  assert.equal(data.pool.reports[id], 'occupied');
  assert.equal((await run('status()')).stages.filter(state => state === 'ready').length, 0);
  editor.textContent = '';
  mutate();
  await run('queue');
  tab.frozen = true;
  assert.equal((await run('status()')).stages.filter(state => state === 'ready').length, 1);
  await run('openChat()');
  assert.equal(inWindow(1)[1].id, id);
  assert(disconnected);
  assert.equal(transitionEnd, null);
  assert.equal(data.pool.reports[id], undefined);
});

test('changing document invalidates cached readiness and cleanup needs live confirmation', async () => {
  const { data, chrome, run, tabs, ids } = await setup();
  for (const id of ids) {
    data.pool.reports[id] = 'ready';
    tabs.get(id).frozen = true;
  }
  chrome.tabs.onUpdated.fire(ids[0], { status: 'loading' });
  await run('queue');
  assert.equal((await run('status()')).stages.filter(state => state === 'ready').length, 1);
  data.target = 0;
  await run('maintain()');
  assert(ids.every(id => tabs.has(id)));
});

test('missing editor and reload do not change the count of usable reserve tabs', async () => {
  const { data, run, ids, tabs } = await setup();
  for (const id of ids) data.pool.reports[id] = 'waiting';
  const before = await run('status()');
  assert.deepEqual([...before.stages], ['loaded', 'loaded']);
  for (const id of ids) tabs.get(id).status = 'loading';
  assert.equal((await run('status()')).stages.length, 2);
});

test('additional URL parameters cannot inject a prompt or override temporary mode', async () => {
  const { run } = await setup();
  assert(run("temporary(CHAT + '&model=auto')"));
  for (const extra of ['&q=hi', '&prompt=test', '&temporary-chat=false', '&unknown=true']) {
    assert(!run('temporary(CHAT + ' + JSON.stringify(extra) + ')'));
  }
});

test('macOS can ignore initial minimize requests or restore the window during startup', async () => {
  const { timers, wins, data, run } = await setup({ ignoreMinimize: 2 });
  const reserve = wins.get(data.pool.windowId);
  assert.equal(reserve.state, 'normal');
  timers.get(300)();
  await run('queue');
  assert.equal(reserve.state, 'minimized');
  reserve.state = 'normal';
  timers.get(1200)();
  await run('queue');
  assert.equal(reserve.state, 'minimized');
  assert.equal(wins.get(1).state, undefined);
});

test('minimize retries leave unrelated tabs, active chats and former reserves alone', async () => {
  for (const change of ['extra', 'active', 'released']) {
    const { timers, data, wins, tabs, run, add } = await setup();
    const { windowId, anchorId, ids } = data.pool;
    const reserve = wins.get(windowId);
    reserve.state = 'normal';
    if (change === 'extra') add(windowId, 'https://example.com/');
    if (change === 'active') {
      tabs.get(anchorId).active = false;
      tabs.get(ids[0]).active = true;
    }
    if (change === 'released') data.pool = null;
    timers.get(300)();
    await run('queue');
    assert.equal(reserve.state, 'normal');
  }
});

test('refilling minimizes a dedicated reserve if Brave raised it during transfer', async () => {
  const { data, wins, run } = await setup();
  const reserve = wins.get(data.pool.windowId);
  await run('openChat()');
  reserve.state = 'normal';
  await run('maintain()');
  assert.equal(reserve.state, 'minimized');
  assert(wins.get(1).focused);
});

test('popup keeps reserve order while the empty composer initializes', async () => {
  const { chrome, run, tabs, ids, data } = await setup();
  const [first, second] = ids;
  for (const id of ids) tabs.get(id).status = 'loading';
  const stages = async () => [...(await run('status()')).stages];
  assert.deepEqual(await stages(), ['loading', 'loading']);
  const sender = { id: 'test', frameId: 0, url: CHAT, tab: tabs.get(second) };
  const report = async state => {
    chrome.runtime.onMessage.fire({ type: 'composer', state }, sender, () => {});
    await run('queue');
  };
  await report('waiting');
  assert.deepEqual(await stages(), ['loading', 'loaded']);
  await report('editor');
  assert.deepEqual(await stages(), ['loading', 'editor']);
  await report('ready');
  assert.deepEqual(await stages(), ['loading', 'ready']);
  assert.deepEqual(data.pool.ids, [first, second]);
  await report('editor');
  assert.deepEqual(await stages(), ['loading', 'editor']);
});

test('only the final stage of the pictured Temporary Chat toolbar is ready', () => {
  const { editor, effort, mic, arrow } = mockComposer();
  const document = {
    hidden: true, addEventListener() {}, getElementById: () => editor, querySelector: () => null
  };
  const ctx = vm.createContext({ document, chrome: { runtime: { onMessage: event() } } });
  vm.runInContext(read('content.js'), ctx);
  const check = () => vm.runInContext('composerState()', ctx);
  editor.isContentEditable = false;
  assert.equal(check(), 'disabled', '1: no usable editor');
  editor.isContentEditable = true;
  assert.equal(check(), 'editor', '2: editable with a gray arrow and placeholder');
  arrow.color = 'blue';
  assert.equal(check(), 'editor', '3: blue arrow and placeholder');
  mic.disabled = false;
  assert.equal(check(), 'editor', 'microphone alone is insufficient');
  effort.textContent = 'High';
  assert.equal(check(), 'ready', 'ready: loaded picker, active microphone, empty prompt');
  assert(arrow.disabled);
  editor.textContent = 'draft';
  assert.equal(check(), 'occupied');
});

test('hidden, disabled or missing toolbar controls never signal readiness', () => {
  const { editor, effort, mic } = mockComposer();
  const ctx = vm.createContext({
    editor, document: { addEventListener() {} }, chrome: { runtime: { onMessage: event() } }
  });
  vm.runInContext(read('content.js'), ctx);
  const ready = () => vm.runInContext('composerControlReady(editor)', ctx);
  effort.textContent = 'High';
  assert.equal(ready(), false);
  mic.disabled = false;
  effort.checkVisibility = () => false;
  assert.equal(ready(), false);
  effort.checkVisibility = () => true;
  effort.closest = () => ({});
  assert.equal(ready(), false);
  effort.closest = () => null;
  effort.textContent = 'Loading';
  assert.equal(ready(), false);
  effort.textContent = 'Medium';
  assert.equal(ready(), true);
  effort.textContent = '';
  assert.equal(ready(), false);
});

const partner = 'a'.repeat(32);
const external = {
  type: 'open-temporary-chat', prompt: 'Analyze captions\n<plain text>', submit: true,
  requestId: '00000000-0000-4000-8000-000000000001'
};
function sendExternal(chrome, msg = external, sender = { id: partner, url: 'chrome-extension://' + partner + '/worker.js' }) {
  return new Promise(resolve => {
    assert.equal(chrome.runtime.onMessageExternal.fire(msg, sender, resolve), true);
  });
}

test('external requests require explicit pairing and valid parameters before any tab allocation', async () => {
  const { chrome, data, inWindow } = await setup();
  assert.equal((await sendExternal(chrome)).error, 'unauthorized');
  data.trustedId = partner;
  for (const sender of [{}, { id: 'b'.repeat(32) }, { id: partner, url: 'https://youtube.com/' },
    { id: partner, tab: { incognito: true } }]) {
    assert.equal((await sendExternal(chrome, external, sender)).error, 'unauthorized');
  }
  for (const invalid of [{ type: 'open' }, { prompt: '' }, { prompt: 'a'.repeat(200001) },
    { submit: 'true' }, { requestId: 'private data' }]) {
    assert.equal((await sendExternal(chrome, { ...external, ...invalid })).error, 'invalid-request');
  }
  assert.equal(inWindow(1).length, 1);
});

function promptPage() {
  const listeners = {};
  const events = {
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; }
  };
  const page = { clicks: 0, listeners, buttons: [] };
  const form = { querySelectorAll: () => page.buttons };
  function control() {
    return { closest: selector => selector === 'form' ? form : null, getClientRects: () => [1],
      checkVisibility: () => true, matches: () => false, querySelector: () => null };
  }
  class HTMLTextAreaElement {
    constructor() {
      Object.assign(this, control(), { tagName: 'TEXTAREA', isConnected: true });
      this.value = '';
    }
    set value(text) { this.text = text; }
    get value() { return this.text; }
    focus() {}
    dispatchEvent() {}
  }
  page.editor = new HTMLTextAreaElement();
  page.replaceEditor = () => {
    page.editor.isConnected = false;
    page.editor = new HTMLTextAreaElement();
  };
  page.button = (attributes = {}) => ({
    ...control(), textContent: '', getAttribute: key => attributes[key] || null,
    click() { page.clicks++; }
  });
  const onMessage = event();
  const document = {
    ...events, hidden: false, querySelector: () => null, getElementById: () => page.editor
  };
  const onChanged = { ...event(), removeListener() {} };
  class DataTransfer {
    setData(type, value) { this[type] = value; }
  }
  class ClipboardEvent {
    constructor(type, options) { Object.assign(this, options, { type }); }
  }
  page.useRichText = () => {
    page.editor = {
      ...control(), tagName: 'DIV', isContentEditable: true, isConnected: true,
      textContent: '', children: [], focus() {},
      dispatchEvent(event) {
        page.paste = event.clipboardData;
        this.children = page.paste['text/plain'].split('\n').map(textContent => ({
          tagName: 'P', textContent, querySelector: () => null
        }));
        return false;
      }
    };
  };
  const ctx = vm.createContext({
    DataTransfer, ClipboardEvent,
    chrome: { runtime: { id: 'test', onMessage }, storage: {
      local: { get: async () => ({ trustedId: partner }) }, onChanged
    } },
    URL, Event, HTMLTextAreaElement, document, window: events, location: { href: CHAT },
    crypto: { randomUUID: () => 'document-token' }, getComputedStyle: () => ({ pointerEvents: 'auto' }),
    setInterval(fn) { page.tick = fn; }, clearInterval() {},
    setTimeout(fn) { page.timeout = fn; }, clearTimeout() {}
  });
  vm.runInContext(read('content.js'), ctx);
  vm.runInContext(read('prompt.js'), ctx);
  page.message = message => new Promise(resolve => {
    const sender = { id: 'test' };
    if (message.type === 'release') return resolve();
    const pending = onMessage.fire(message, sender, resolve);
    if (!pending) resolve();
  });
  page.start = (opts = {}) => page.message({ ...external, type: 'fill-prompt',
    deadline: Date.now() + 60000, senderId: partner, token: 'document-token', ...opts });
  page.revoke = () => onChanged.fire({ trustedId: {} }, 'local');
  page.navigate = () => { ctx.location.href = 'https://chatgpt.com/'; };
  return page;
}

test('paired sender uses one warm tab, refills independently and clicks a late Send button once', async () => {
  const { chrome, data, ids, inWindow, run } = await setup();
  const page = promptPage();
  data.trustedId = partner;
  const delivered = [];
  chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === 'fill-prompt') delivered.push(id);
    return page.message(message);
  };
  const result = sendExternal(chrome);
  await new Promise(resolve => setImmediate(resolve));
  await run('queue');
  assert.deepEqual(delivered, [ids[0]]);
  assert.equal(inWindow(1).length, 2);
  assert.equal(inWindow(1)[1].url, CHAT);
  assert.equal(page.editor.value, external.prompt);
  assert.equal(data.pool.ids.length, 2);
  assert(!JSON.stringify(data).includes('Analyze captions'));
  assert.equal((await sendExternal(chrome)).error, 'busy');
  page.buttons = [page.button({ 'data-testid': 'voice-button' })];
  await page.tick();
  page.buttons = [Object.assign(page.button({ 'data-testid': 'send-button' }), { disabled: true })];
  await page.tick();
  assert.equal(page.clicks, 0);
  page.buttons = [page.button({ 'aria-label': 'Send message' })];
  await page.tick();
  await page.tick();
  assert.equal((await result).status, 'clicked');
  assert.equal(page.clicks, 1);
  assert.equal((await sendExternal(chrome)).error, 'duplicate');
  assert.equal(inWindow(1).length, 2);
});

test('replacement editor, fill-only, and late semantic submit controls', async () => {
  const page = promptPage();
  const result = page.start();
  page.replaceEditor();
  await page.tick();
  assert.equal(page.editor.value, external.prompt);
  page.buttons = [page.button({ type: 'submit' })];
  await page.tick();
  assert.equal((await result).status, 'clicked');
  assert.equal(page.clicks, 1);
  const draft = promptPage();
  const filled = draft.start({ submit: false });
  await draft.tick();
  assert.equal((await filled).status, 'filled');
  assert.equal(draft.clicks, 0);
});

test('draft, change, revocation, timeout and navigation fail closed', async () => {
  for (const reason of ['draft', 'edit', 'changed', 'timeout', 'navigation', 'revoked']) {
    const page = promptPage();
    if (reason === 'draft') page.editor.value = 'existing';
    const result = page.start();
    if (reason === 'edit') page.listeners.beforeinput({ isTrusted: true });
    if (reason === 'changed') page.editor.value = 'different';
    if (reason === 'timeout') page.timeout();
    if (reason === 'navigation') page.navigate();
    if (reason === 'revoked') page.revoke();
    page.buttons = [page.button({ 'data-testid': 'send-button' })];
    await page.tick();
    assert.equal((await result).ok, false, reason);
    assert.equal(page.clicks, 0);
    if (reason === 'draft') assert.equal(page.editor.value, 'existing');
  }
});

test('multiline captions reach the rich editor as plain text and one click', async () => {
  const page = promptPage();
  page.useRichText();
  const prompt = 'Analyze\n\n<caption>\nПривет 🌐\nLast line';
  const result = page.start({ prompt });
  assert.deepEqual(Object.keys(page.paste), ['text/plain']);
  assert.equal(page.paste['text/plain'], prompt);
  page.buttons = [page.button({ 'data-testid': 'send-button' })];
  await page.tick();
  assert.equal((await result).status, 'clicked');
  assert.equal(page.clicks, 1);
  assert.equal(await page.start(), undefined);
  assert.equal(page.clicks, 1);
});

test('disabled, ambiguous and voice buttons cannot trigger a fallback click', async () => {
  const page = promptPage();
  const result = page.start();
  const send = () => page.button({ 'data-testid': 'send-button' });
  page.buttons = [Object.assign(send(), { disabled: true }), page.button({ type: 'submit' })];
  await page.tick();
  page.buttons = [send(), send()];
  await page.tick();
  page.buttons = [page.button({ type: 'submit', 'aria-label': 'Start voice mode' })];
  await page.tick();
  assert.equal(page.clicks, 0);
  page.buttons = [page.button({ 'aria-label': 'Отправить сообщение' })];
  await page.tick();
  assert.equal((await result).status, 'clicked');
  assert.equal(page.clicks, 1);
});

test('a missing content script may retry the handshake but a lost payload response never replays', async () => {
  const { chrome, data, inWindow } = await setup();
  data.trustedId = partner;
  let probes = 0;
  let attempts = 0;
  chrome.tabs.sendMessage = async (id, message) => {
    if (message.type === 'prompt-probe') {
      if (++probes === 1) throw Error('Not loaded yet');
      return 'new-document';
    }
    if (message.type === 'fill-prompt') {
      attempts++;
      throw Error('Lost connection');
    }
  };
  assert.equal((await sendExternal(chrome)).error, 'delivery-unknown');
  assert.equal(probes, 2);
  assert.equal(attempts, 1);
  assert.equal(inWindow(1).length, 2);
});
