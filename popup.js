'use strict';

const byId = id => document.getElementById(id);
let count;
let saving = false;
let refreshing = false;

async function ask(type) {
  const result = await chrome.runtime.sendMessage({ type });
  if (!result?.ok) throw Error('Unavailable');
  return result.value;
}

function error(text) {
  byId('error').textContent = text;
  byId('error').hidden = !text;
}

function controls() {
  byId('target').value = count === 0 ? 'Off' : count;
  byId('less').disabled = saving || count === 0;
  byId('more').disabled = saving || count === 5;
}

const indicators = {
  loading: ['red', 'Loading'],
  unavailable: ['red', 'Tab unavailable'],
  access: ['red', 'Check site access'],
  redirect: ['red', 'Check ChatGPT sign-in'],
  occupied: ['yellow', 'Tab already in use'],
  dialog: ['yellow', 'Dialog open'],
  visible: ['yellow', 'Tab visible'],
  loaded: ['yellow', 'Waiting for the composer'],
  editor: ['yellow', 'Composer initializing'],
  ready: ['green', 'Ready to type']
};

const checkError = 'Can’t check tabs.';
let previousStages;
function renderDots(stages) {
  const key = stages.join(',');
  if (key === previousStages) return;
  const dots = stages.map((stage, index) => {
    const [color, label] = indicators[stage] || indicators.unavailable;
    const dot = document.createElement('span');
    dot.className = 'dot ' + color;
    dot.title = 'Tab ' + (index + 1) + ' · ' + label;
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', dot.title);
    return dot;
  });
  byId('status').replaceChildren(...dots);
  previousStages = key;
}

async function refresh() {
  if (refreshing || saving) return;
  refreshing = true;
  try {
    const state = await ask('status');
    if (saving) return;
    count = state.target;
    controls();
    renderDots(state.stages);
    if (byId('error').textContent === checkError) error('');
  } catch {
    renderDots([]);
    error(checkError);
  } finally {
    refreshing = false;
  }
}

async function adjust(delta) {
  if (saving || count == null) return;
  saving = true;
  controls();
  error('');
  try {
    await chrome.storage.local.set({ target: count + delta });
    count += delta;
  } catch {
    error('Couldn’t save the tab count. Try again.');
  } finally {
    saving = false;
    controls();
    refresh();
  }
}

byId('less').onclick = () => adjust(-1);
byId('more').onclick = () => adjust(1);
byId('open').onclick = async () => {
  byId('open').disabled = true;
  try {
    await ask('open');
    window.close();
  } catch {
    error('Couldn’t activate the chat. Check your tabs.');
    byId('open').disabled = false;
  }
};

byId('shortcut').onclick = async () => {
  try {
    await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    window.close();
  } catch {
    error('Open brave://extensions/shortcuts to change the shortcut.');
  }
};
chrome.commands.getAll().then(commands => {
  const shortcut = commands.find(c => c.name === 'open-temporary-chat')?.shortcut;
  if (shortcut) {
    byId('keys').textContent = shortcut;
    byId('shortcut').setAttribute('aria-label', 'Change shortcut in Brave, currently ' + shortcut);
  }
}).catch(() => error('Couldn’t read the shortcut.'));

refresh();
setInterval(refresh, 750);

const trusted = byId('trusted');
const receiver = byId('receiver');
receiver.value = chrome.runtime.id;
receiver.onclick = () => receiver.select();

function pairing(id) {
  trusted.value = id || '';
  trusted.readOnly = !!id;
  byId('pairing').textContent = id ? 'Connected · Auto-send allowed' : 'Access off';
  byId('disconnect').disabled = !id;
  byId('connect').disabled = !!id;
}

chrome.storage.local.get('trustedId').then(({ trustedId }) => pairing(trustedId))
  .catch(() => error('Couldn’t load extension access.'));
byId('connect').onclick = async () => {
  const id = trusted.value.trim();
  if (!/^[a-p]{32}$/.test(id) || id === chrome.runtime.id) {
    byId('pairing').textContent = 'Enter the other extension’s 32-letter ID.';
    return;
  }
  try {
    await chrome.storage.local.set({ trustedId: id });
    pairing(id);
  } catch {
    error('Couldn’t save extension access.');
  }
};
byId('disconnect').onclick = async () => {
  try {
    await chrome.storage.local.remove('trustedId');
    pairing(null);
  } catch {
    error('Couldn’t revoke extension access.');
  }
};
