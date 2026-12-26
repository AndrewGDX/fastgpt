'use strict';

// The empty Send arrow can turn blue while the effort picker is still a
// loading placeholder. Wait for a real value in the composer's toolbar.
const effortLabel = /^(?:minimal|low|medium|high|extra high|xhigh|light|standard|extended|heavy|auto|instant|thinking|pro)$/i;

function controlVisible(node) {
  return !node.closest('[hidden], [inert], [aria-hidden="true"], [aria-busy="true"], [disabled], [aria-disabled="true"], [role="menu"], [role="listbox"], .sr-only') &&
    node.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
}

function composerControlReady(editor) {
  const root = editor.closest('form') || editor.closest('[data-type="unified-composer"], #thread-bottom');
  if (!root) return false;

  // A disabled dictation button is another indication of incomplete setup.
  const mic = root.querySelector('button[data-testid*="dictat" i], button[aria-label*="dictat" i], button[aria-label*="microphone" i]');
  if (mic && (mic.disabled || mic.closest('[aria-disabled="true"], [aria-busy="true"]'))) return false;

  // Read only the toolbar, never the editor or a hidden menu of choices.
  const controls = root.querySelectorAll('button, [role="button"], [role="combobox"], [data-testid*="effort" i], [data-testid*="thinking" i], span, div');
  for (const node of controls) {
    if (node.contains(editor) || editor.contains(node)) continue;
    if (node.childElementCount && !node.matches('button, [role="button"], [role="combobox"]')) continue;
    const label = node.textContent.trim();
    if (!label || label.length > 40 || /^(loading|please wait|загрузка|[. …]+)[. …]*$/i.test(label)) continue;
    if (!effortLabel.test(label) && !node.matches('[data-testid*="effort" i], [data-testid*="thinking" i]')) continue;
    if (controlVisible(node)) return true;
  }
  return false;
}

// Called only for tabs in the worker's reserve. A minimized renderer can
// have no layout boxes even when the editor is initialized.
function composerState() {
  if (!document.hidden) return 'visible';
  if (document.querySelector('[data-message-author-role="user"], [data-message-author-role="assistant"], [data-testid="stop-button"]')) {
    return 'occupied';
  }
  if (document.querySelector('dialog[open], [aria-modal="true"][data-state="open"]')) return 'dialog';

  const editor = findEditor();
  if (!editor) return 'waiting';
  if (editor.disabled || editor.readOnly || editor.closest('[inert], [aria-disabled="true"], [hidden]')) return 'disabled';
  if (editor.tagName === 'TEXTAREA') {
    if (editor.value.length) return 'occupied';
  } else {
    if (!editor.isContentEditable) return 'disabled';
    if (editor.textContent.trim() || editor.querySelector('img, video, [contenteditable="false"]')) return 'occupied';
  }
  return composerControlReady(editor) ? 'ready' : 'editor';
}

let observer;
let previous;
function stopWatching() {
  observer?.disconnect();
  observer = null;
  document.removeEventListener('visibilitychange', report);
  document.removeEventListener('input', report, true);
  document.removeEventListener('transitionend', report, true);
  document.removeEventListener('animationend', report, true);
  window.removeEventListener('pagehide', stopWatching);
}

function report() {
  if (!observer) return;
  const state = composerState();
  if (state === 'visible') stopWatching();
  if (state === previous) return;
  previous = state;
  try {
    chrome.runtime.sendMessage({ type: 'composer', state }).catch(stopWatching);
  } catch {
    stopWatching();
  }
}

function watch() {
  if (!document.hidden) return;
  previous = undefined;
  if (observer) {
    report();
    return;
  }
  observer = new MutationObserver(report);
  observer.observe(document, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['contenteditable', 'disabled', 'aria-disabled', 'readonly', 'hidden', 'inert',
      'data-state', 'aria-hidden', 'aria-busy', 'aria-label', 'role', 'data-testid', 'type', 'class', 'style', 'id']
  });
  document.addEventListener('visibilitychange', report);
  document.addEventListener('input', report, true);
  // The picker can fade in after the last DOM mutation.
  document.addEventListener('transitionend', report, true);
  document.addEventListener('animationend', report, true);
  window.addEventListener('pagehide', stopWatching);
  report();
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'check-ready') reply(composerState());
  if (message?.type === 'watch') watch();
  if (message?.type === 'release') stopWatching();
});

// The document can be usable while the browser is still fetching assets.
document.addEventListener('DOMContentLoaded', () => {
  if (document.hidden) chrome.runtime.sendMessage({ type: 'page-loaded' }).catch(() => {});
}, { once: true });

function findEditor() {
  return document.querySelector([
    '#prompt-textarea[contenteditable="true"]',
    '[contenteditable="true"][data-placeholder][role="textbox"]',
    'form .ProseMirror[contenteditable="true"]',
    '[data-testid="composer-text-input"][contenteditable="true"]'
  ].join(', ')) || document.getElementById('prompt-textarea') ||
    document.querySelector('form textarea[name="prompt-textarea"]');
}
