'use strict';

const CHAT = 'https://chatgpt.com/?temporary-chat=true';
const ANCHOR = chrome.runtime.getURL('reserve.html');
const POPUP = chrome.runtime.getURL('popup.html');
const COMMAND = 'open-temporary-chat';
const ALARM = 'maintain-pool';

// Commands, pool changes and tab events must never allocate the same tab twice.
let queue = Promise.resolve();
function serial(work) {
  const result = queue.then(work);
  queue = result.catch(() => console.warn('FastGPT could not complete an operation.'));
  return result;
}

async function target() {
  const { target } = await chrome.storage.local.get({ target: 2 });
  return Number.isInteger(target) && target >= 0 && target <= 5 ? target : 2;
}

const save = pool => chrome.storage.session.set({ pool });
const tabById = id => chrome.tabs.get(id).catch(() => null);
function notify(id, type) {
  chrome.tabs.sendMessage(id, { type }, { frameId: 0 }).catch(() => {});
}
function release(id) {
  notify(id, 'release');
  return chrome.tabs.update(id, { autoDiscardable: true }).catch(() => {});
}
const anchors = () => chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [ANCHOR] });

async function isAnchor(tab) {
  if (!tab || tab.pendingUrl && tab.pendingUrl !== ANCHOR) return false;
  if (tab.url) return tab.url === ANCHOR;
  // Tab URLs may be redacted without the broad "tabs" permission.
  return (await anchors()).some(context => context.tabId === tab.id);
}

async function forget(pool, id) {
  delete pool.reports?.[id];
  pool.ids = pool.ids.filter(other => other !== id);
  await save(pool);
  await release(id);
}

// Never infer ownership from a ChatGPT URL. Only this session's created IDs
// qualify. If the anchor disappears or someone takes a tab, relinquish it.
async function currentPool() {
  const { pool } = await chrome.storage.session.get('pool');
  if (!pool) return null;
  pool.reports ??= {};
  const win = await chrome.windows.get(pool.windowId, { populate: true }).catch(() => null);
  const anchor = win?.tabs.find(t => t.id === pool.anchorId);
  if (!anchor || win.incognito || (anchor.status !== 'loading' && !await isAnchor(anchor))) {
    await save(null);
    await Promise.all(pool.ids.map(release));
    return null;
  }
  for (const id of [...pool.ids]) {
    const tab = win.tabs.find(t => t.id === id);
    if (!tab || tab.active || tab.pinned || tab.incognito) await forget(pool, id);
  }
  return pool;
}

// macOS can finish showing the native window after windows.create resolves.
// Only minimize a dedicated reserve. Never hide a window the user took over.
async function minimizeReserve(pool) {
  const win = await chrome.windows.get(pool.windowId, { populate: true }).catch(() => null);
  if (!win || win.incognito || win.state === 'minimized') return;
  const active = win.tabs.find(tab => tab.active);
  if (active?.id !== pool.anchorId || !await isAnchor(active)) return;
  if (win.tabs.some(tab => tab.id !== pool.anchorId && !pool.ids.includes(tab.id))) return;
  await chrome.windows.update(win.id, { state: 'minimized' }).catch(() => {});
}

function verifyMinimized(windowId, anchorId) {
  // Keep retries off the shortcut queue until each check is due.
  for (const delay of [300, 1200]) {
    setTimeout(() => {
      serial(async () => {
        const { pool } = await chrome.storage.session.get('pool');
        if (pool?.windowId === windowId && pool.anchorId === anchorId) {
          await minimizeReserve(pool);
        }
      });
    }, delay);
  }
}

async function createPool() {
  // Reuse a restored empty reserve window, never a restored chat.
  const contexts = await anchors();
  let anchor;
  for (const context of contexts) {
    const tabs = await chrome.tabs.query({ windowId: context.windowId });
    if (tabs.length === 1 && tabs[0].id === context.tabId && !tabs[0].incognito) {
      anchor = tabs[0];
      break;
    }
  }
  if (!anchor) {
    const win = await chrome.windows.create({ url: ANCHOR, focused: false, state: 'minimized' });
    // Request it separately too, before the spare tabs are added.
    await chrome.windows.update(win.id, { state: 'minimized' }).catch(() => {});
    anchor = win.tabs[0];
  }
  const pool = { windowId: anchor.windowId, anchorId: anchor.id, ids: [], reports: {} };
  await save(pool);
  verifyMinimized(pool.windowId, pool.anchorId);
  return pool;
}

function temporary(url) {
  if (url === CHAT) return true;
  try {
    const u = new URL(url);
    return u.origin === 'https://chatgpt.com' && u.pathname === '/' && !u.hash &&
      !u.username && !u.password && u.searchParams.getAll('temporary-chat').length === 1 &&
      u.searchParams.get('temporary-chat') === 'true' &&
      [...u.searchParams.keys()].every(k => ['temporary-chat', 'model', 'hints'].includes(k) || k.startsWith('utm_'));
  } catch {
    return false;
  }
}

function blocked(tab, pool, allowLoading = false) {
  if (!tab || tab.windowId !== pool.windowId || tab.incognito || tab.active || tab.pinned) return 'unavailable';
  if (tab.discarded || tab.pendingUrl || (!allowLoading && tab.status !== 'complete')) return 'loading';
  if (!tab.url) return 'access';
  if (!temporary(tab.url)) return 'redirect';
  return null;
}

const states = new Set(['ready', 'editor', 'waiting', 'occupied', 'dialog', 'visible', 'disabled']);

// Reports come from the hidden main frame of a tab we created. Never accept
// a readiness report from an unrelated tab, or after navigation/delivery.
async function record(sender, state) {
  const { pool } = await chrome.storage.session.get('pool');
  const id = sender.tab.id;
  if (!pool?.ids.includes(id)) return;
  const tab = await tabById(id);
  if (blocked(tab, pool, true) || tab.url !== sender.url) return;
  if (state === 'page-loaded') {
    notify(id, 'watch');
    return;
  }
  pool.reports ??= {};
  pool.reports[id] = state;
  await save(pool);
}

// A browser load and an initialized editor are separate milestones.
// Neither is required for handing over an untouched, in-flight preload.
function availability(tab, pool) {
  if (!tab || tab.windowId !== pool.windowId || tab.active || tab.pinned ||
      tab.incognito || tab.discarded) return 'unavailable';
  const report = pool.reports[tab.id];
  if (['occupied', 'visible', 'dialog'].includes(report)) return report;

  // Before the first commit Brave can expose only pendingUrl. Never let
  // an unrelated navigation ride along with a previously valid URL.
  if (tab.pendingUrl) {
    if (!temporary(tab.pendingUrl)) return 'redirect';
    if (tab.url && tab.url !== 'about:blank' && !temporary(tab.url)) return 'redirect';
    return 'loading';
  }
  if (!tab.url) return 'access';
  if (!temporary(tab.url)) return 'redirect';
  if (report === 'ready' || report === 'editor') return report;
  return report || tab.status === 'complete' ? 'loaded' : 'loading';
}

const priority = ['ready', 'editor', 'loaded', 'loading'];
async function inventory(pool, count) {
  if (!pool || !count) return [];
  return Promise.all(pool.ids.slice(0, count).map(async id => {
    const state = availability(await tabById(id), pool);
    return { id, state };
  }));
}

// Closing a tab needs stronger evidence than moving it. Only cleanup waits
// for a live response, and it never closes a suspended or loading document.
async function safeToClose(pool, id) {
  const tab = await tabById(id);
  if (blocked(tab, pool) || tab.frozen) return false;
  let timer;
  try {
    const state = await Promise.race([
      chrome.tabs.sendMessage(id, { type: 'check-ready' }, { frameId: 0 }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 400); })
    ]);
    return (state === 'ready' || state === 'editor') && !blocked(await tabById(id), pool);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function maintain() {
  const count = await target();
  let pool = await currentPool();
  if (!pool && !count) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  if (!pool) pool = await createPool();

  // A redirected tab occupies its slot until closed. Replacing every failed
  // login or challenge page would create an unbounded stream of tabs.
  const excess = pool.ids.slice(count);
  if (!excess.length) delete pool.cleanupUntil;
  else pool.cleanupUntil ??= Date.now() + 60000;
  for (const id of excess) {
    if (await safeToClose(pool, id)) {
      await chrome.tabs.remove(id);
      delete pool.reports?.[id];
      pool.ids = pool.ids.filter(other => other !== id);
    } else if (Date.now() >= pool.cleanupUntil) {
      // Preserve unverifiable tabs instead of closing a possible draft.
      await forget(pool, id);
    }
  }
  if (pool.ids.length <= count) delete pool.cleanupUntil;
  await save(pool);
  if (!count) {
    if (pool.ids.length) return;
    const tabs = await chrome.tabs.query({ windowId: pool.windowId });
    if (tabs.length === 1 && tabs[0].id === pool.anchorId && await isAnchor(tabs[0])) {
      await chrome.tabs.remove(pool.anchorId);
    }
    await save(null);
    await chrome.alarms.clear(ALARM);
    return;
  }

  for (const id of pool.ids.slice(0, count)) {
    const tab = await tabById(id);
    if (tab?.discarded && tab.windowId === pool.windowId && !tab.active &&
        temporary(tab.url) && !tab.pendingUrl) await chrome.tabs.reload(id);
    if (!blocked(tab, pool) && !tab.frozen) notify(id, 'watch');
  }
  while (pool.ids.length < count) {
    const tab = await chrome.tabs.create({ windowId: pool.windowId, url: CHAT, active: false });
    pool.ids.push(tab.id);
    await save(pool);
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
  }
  await minimizeReserve(pool);
}

async function destination(source, pool) {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const contexts = await anchors();
  const candidates = windows.filter(w => !w.incognito && w.id !== pool?.windowId &&
    !contexts.some(a => a.windowId === w.id));
  return candidates.find(w => w.id === source?.windowId) ||
    candidates.find(w => w.focused) || candidates.find(w => w.state !== 'minimized') || candidates[0];
}

async function show(win, id) {
  if (win.state === 'minimized') await chrome.windows.update(win.id, { state: 'normal' });
  await chrome.tabs.update(id, { active: true });
  if (!win.focused) await chrome.windows.update(win.id, { focused: true });
}

async function openChat(source) {
  if (source?.incognito) throw Error('Private window');
  const pool = await currentPool();
  const [dest, rows] = await Promise.all([
    destination(source, pool), target().then(count => inventory(pool, count))
  ]);
  // Only sort for delivery. Keep the popup dots in reserve order.
  rows.sort((a, b) => priority.indexOf(a.state) - priority.indexOf(b.state));
  for (const { id, state } of rows) {
    if (!priority.includes(state)) continue;
    if (!priority.includes(availability(await tabById(id), pool))) continue;
    let win = dest;
    try {
      if (win) await chrome.tabs.move(id, { windowId: win.id, index: -1 });
      else win = await chrome.windows.create({ tabId: id, focused: true });
    } catch {
      // A move can fail after detachment. Never open a duplicate on an
      // ambiguous result, even if focusing the destination fails.
      const tab = await tabById(id);
      if (tab?.windowId === pool.windowId) continue;
      await forget(pool, id);
      if (!tab || tab.windowId !== dest?.id) throw Error('Could not confirm tab transfer');
      await show(dest, id);
      return id;
    }
    await forget(pool, id);
    await show(win, id);
    return id;
  }
  if (dest) {
    const tab = await chrome.tabs.create({ windowId: dest.id, url: CHAT, active: true });
    await show(dest, tab.id);
    return tab.id;
  }
  const win = await chrome.windows.create({ url: CHAT, focused: true });
  return win.tabs[0].id;
}

function request(source) {
  const result = serial(() => openChat(source));
  const refill = () => { serial(maintain); };
  result.then(refill, refill);
  return result;
}

async function status() {
  const pool = await currentPool();
  const count = await target();
  const rows = await inventory(pool, count);
  return { target: count, stages: rows.map(row => row.state) };
}

async function boot() {
  await chrome.alarms.clear('reserve-maintenance-v3');
  await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  await maintain();
}

chrome.runtime.onInstalled.addListener(() => { serial(boot); });
chrome.runtime.onStartup.addListener(() => { serial(boot); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) serial(maintain);
});
chrome.commands.onCommand.addListener((name, tab) => {
  if (name === COMMAND && !tab?.incognito) request(tab);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.target) serial(boot);
});

function taken(id) {
  serial(async () => {
    const { pool } = await chrome.storage.session.get('pool');
    if (!pool || (id !== pool.anchorId && !pool.ids.includes(id))) return;
    if (pool.ids.includes(id)) await forget(pool, id);
    await maintain();
  });
}
chrome.tabs.onUpdated.addListener((id, change) => {
  if (!change.status && !change.url && !change.discarded) return;
  serial(async () => {
    const { pool } = await chrome.storage.session.get('pool');
    if (!pool?.ids.includes(id)) return;
    if (change.status === 'loading' || change.url || change.discarded) {
      delete pool.reports?.[id];
      await save(pool);
    }
    const tab = await tabById(id);
    if (!blocked(tab, pool)) notify(id, 'watch');
  });
});
chrome.tabs.onDetached.addListener(taken);
chrome.tabs.onActivated.addListener(({ tabId }) => { taken(tabId); });
chrome.tabs.onRemoved.addListener((id, info) => {
  if (!info.isWindowClosing) taken(id);
});
chrome.windows.onRemoved.addListener(id => {
  serial(async () => {
    const { pool } = await chrome.storage.session.get('pool');
    if (pool?.windowId === id) await maintain();
  });
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  const pageLoaded = message?.type === 'page-loaded';
  if ((pageLoaded || (message?.type === 'composer' && states.has(message.state))) &&
      sender.frameId === 0 && sender.tab?.id != null && temporary(sender.url)) {
    serial(() => record(sender, pageLoaded ? 'page-loaded' : message.state));
    reply(true);
    return false;
  }
  if (sender.url !== POPUP) return false;
  let result;
  if (message?.type === 'open') result = request();
  else if (message?.type === 'status') result = serial(status);
  else return false;
  result.then(value => reply({ ok: true, value }), () => reply({ ok: false }));
  return true;
});

// External requests are accepted only from the configured extension's own
// worker or extension page. Never accept a caller-provided URL or tab ID.
const extensionId = /^[a-p]{32}$/;
const failure = error => ({ ok: false, error });
let handlingPrompt = false;

async function trusted(id) {
  return (await chrome.storage.local.get('trustedId')).trustedId === id;
}

async function deliverPrompt(id, senderId, prompt, submit, deadline) {
  const target = { frameId: 0 };
  // Retry only the empty handshake. A lost response to the actual prompt
  // is ambiguous, so never replay the payload.
  while (Date.now() < deadline) {
    const tab = await tabById(id);
    if (!tab?.active || tab.incognito) return failure('inactive');
    if (tab.pendingUrl && !temporary(tab.pendingUrl)) return failure('navigation');
    if (tab.url && tab.url !== 'about:blank' && !temporary(tab.url)) return failure('navigation');
    if (!tab.pendingUrl && temporary(tab.url)) {
      const token = await chrome.tabs.sendMessage(id, { type: 'prompt-probe' }, target).catch(() => null);
      if (typeof token === 'string' && token) {
        if (!await trusted(senderId)) return failure('revoked');
        return chrome.tabs.sendMessage(id, {
          type: 'fill-prompt', token, senderId, prompt, submit, deadline
        }, target);
      }
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return failure('timeout');
}

async function receivePrompt(message, sender) {
  if (!extensionId.test(sender.id) || sender.tab?.incognito ||
      (sender.url && !sender.url.startsWith('chrome-extension://' + sender.id + '/')) ||
      !await trusted(sender.id)) return failure('unauthorized');

  const { type, prompt, submit = false, requestId } = message ?? {};
  if (type !== COMMAND || typeof prompt !== 'string' || prompt.length > 200000 ||
      !prompt.trim() || typeof submit !== 'boolean' ||
      (requestId !== undefined && (typeof requestId !== 'string' ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)))) {
    return failure('invalid-request');
  }
  if (handlingPrompt) return failure('busy');
  handlingPrompt = true;
  try {
    if (requestId) {
      const { recentRequests = [] } = await chrome.storage.session.get('recentRequests');
      const key = sender.id + '/' + requestId.toLowerCase();
      if (recentRequests.includes(key)) return failure('duplicate');
      await chrome.storage.session.set({ recentRequests: [...recentRequests.slice(-99), key] });
    }
    const deadline = Date.now() + 60000;
    const id = await request();
    // Bound an unresponsive renderer and monitor the target while the
    // external message is open, including across the MV3 idle interval.
    let monitor;
    try {
      const stopped = new Promise(resolve => {
        monitor = setInterval(async () => {
          if (Date.now() >= deadline) return resolve(failure('timeout'));
          const tab = await tabById(id);
          if (!tab) resolve(failure('closed'));
        }, 5000);
      });
      return await Promise.race([
        deliverPrompt(id, sender.id, prompt, submit, deadline), stopped
      ]) || failure('delivery-unknown');
    } finally {
      clearInterval(monitor);
    }
  } finally {
    handlingPrompt = false;
  }
}

chrome.runtime.onMessageExternal.addListener((message, sender, reply) => {
  receivePrompt(message, sender).then(reply, () => reply(failure('delivery-unknown')));
  return true;
});
