'use strict';

// One document can accept one prompt. A new navigation gets a new token.
(() => {
  const token = crypto.randomUUID();
  let claimed = false;
  const fail = error => ({ ok: false, error });

  function temporaryPage() {
    const url = new URL(location.href);
    return url.origin === 'https://chatgpt.com' && url.pathname === '/' && !url.hash &&
      url.searchParams.get('temporary-chat') === 'true' &&
      url.searchParams.getAll('temporary-chat').length === 1 &&
      [...url.searchParams.keys()].every(key => ['temporary-chat', 'model', 'hints'].includes(key) || key.startsWith('utm_'));
  }

  function currentText(editor) {
    if (editor.tagName === 'TEXTAREA') return editor.value;
    // ProseMirror represents each pasted line as a separate paragraph.
    const children = [...editor.children];
    if (children.length && children.every(node => node.tagName === 'P' &&
        !node.querySelector('br:not(.ProseMirror-trailingBreak)'))) {
      return children.map(node => node.textContent).join('\n');
    }
    return editor.innerText;
  }

  function insert(editor, text) {
    editor.focus();
    if (editor.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(editor, text);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    // Plain text only. No HTML, operating-system clipboard or page script.
    const data = new DataTransfer();
    data.setData('text/plain', text);
    const unhandled = editor.dispatchEvent(new ClipboardEvent('paste', {
      bubbles: true, cancelable: true, clipboardData: data
    }));
    if (unhandled && !editor.textContent && document.activeElement === editor) {
      document.execCommand('insertText', false, text);
    }
  }

  function visible(node) {
    return controlVisible(node) && node.getClientRects().length > 0;
  }

  function promptEditor() {
    const primary = findEditor();
    if (primary && visible(primary)) return primary;
    const candidates = [...document.querySelectorAll([
      'main form textarea', 'main form [contenteditable="true"]',
      '[data-type="unified-composer"] [contenteditable="true"]',
      'main [role="textbox"][contenteditable="true"]'
    ].join(', '))].filter(visible);
    return candidates.length === 1 ? candidates[0] : null;
  }

  // Prefer ChatGPT's explicit send actions, then an accessible name,
  // then a unique submit button in the actual editor form. Never click
  // a nearby icon by position or use Enter as a second attempt.
  function sendButton(editor) {
    const form = editor.closest('form');
    const root = form || editor.closest('[data-type="unified-composer"], #thread-bottom') || document;
    const buttons = [...root.querySelectorAll('button, [role="button"]')];
    const matches = [[], [], []];
    for (const button of buttons) {
      const testId = button.getAttribute('data-testid') || '';
      const name = (button.getAttribute('aria-label') || button.title || button.textContent).trim();
      if (/stop|voice|record|dictat|speech|microphone|upload|attach|cancel/i.test(testId + ' ' + name)) continue;
      // An explicit disabled Send button must also block weaker fallbacks.
      if (!button.getClientRects().length || button.closest('[hidden], [aria-hidden="true"]')) continue;
      if (['send-button', 'composer-send-button'].includes(testId) ||
          (button.id === 'composer-submit-button' && button.getAttribute('type') === 'submit')) {
        matches[0].push(button);
      } else if (root !== document && /^(send( message| prompt)?|отправить( сообщение)?)$/i.test(name)) {
        matches[1].push(button);
      } else if (form && button.getAttribute('type') === 'submit' && !name && !testId &&
          buttons.filter(node => node.getAttribute('type') === 'submit').length === 1) {
        matches[2].push(button);
      }
    }
    const best = matches.find(group => group.length);
    if (best?.length !== 1) return null;
    const button = best[0];
    if (!visible(button) || button.disabled || button.matches(':disabled') ||
        getComputedStyle(button).pointerEvents === 'none') return null;
    return button;
  }

  function run({ prompt, submit, deadline, senderId }) {
    const text = prompt.replace(/\r\n?/g, '\n');
    return new Promise(resolve => {
      let done = false;
      let ownInput = false;
      let inserted = null;
      let attempts = 0;
      let checking = false;
      let wasVisible = false;
      const cancel = () => finish(fail('cancelled'));
      const interrupt = event => {
        if (event.isTrusted && (event.key === 'Escape' || event.key === 'Enter')) cancel();
      };
      const edited = event => {
        if (!ownInput && event.isTrusted) cancel();
      };
      const revoked = (changes, area) => {
        if (area === 'local' && changes.trustedId && changes.trustedId.newValue !== senderId) cancel();
      };
      function finish(result) {
        if (done) return;
        done = true;
        clearInterval(interval);
        clearTimeout(timeout);
        window.removeEventListener('pagehide', cancel);
        document.removeEventListener('visibilitychange', tick);
        document.removeEventListener('keydown', interrupt, true);
        document.removeEventListener('beforeinput', edited, true);
        document.removeEventListener('input', edited, true);
        chrome.storage.onChanged.removeListener(revoked);
        resolve(result);
      }

      function safePage() {
        return !document.hidden && temporaryPage() &&
          !document.querySelector('[data-message-author-role], [data-testid="stop-button"], dialog[open], [aria-modal="true"][data-state="open"], [data-testid="attachment-preview"]');
      }

      async function tick() {
        if (done || checking) return;
        checking = true;
        try {
          if (Date.now() >= deadline) return finish(fail('timeout'));
          if (document.hidden && !wasVisible) return;
          wasVisible = true;
          if (!safePage()) return cancel();
          const editor = promptEditor();
          if (!editor || editor.disabled || editor.readOnly ||
              !(editor.isContentEditable || editor.tagName === 'TEXTAREA')) return;
          if (inserted && inserted !== editor) {
            // ChatGPT can replace its initial textarea during hydration.
            if (currentText(editor) === text) inserted = editor;
            else if (!inserted.isConnected && attempts < 2) inserted = null;
            else return cancel();
          }

          if (!inserted) {
            if ((editor.value ?? editor.textContent).length || editor.querySelector('img, video, [contenteditable="false"]')) {
              return finish(fail('draft'));
            }
            attempts++;
            ownInput = true;
            insert(editor, text);
            ownInput = false;
            inserted = editor;
            return;
          }
          if (submit && !sendButton(editor)) return;
          if (editor.querySelector('img, video, [contenteditable="false"]')) return cancel();
          if (currentText(editor) !== text) return finish(fail('text-mismatch'));
          if (!submit) return finish({ ok: true, status: 'filled' });

          const { trustedId } = await chrome.storage.local.get('trustedId');
          if (done) return;
          if (trustedId !== senderId || Date.now() >= deadline || !safePage() ||
              promptEditor() !== editor || currentText(editor) !== text) return cancel();
          const button = sendButton(editor);
          if (!button) return;
          // Claim this click before synchronous application events fire.
          ownInput = true;
          button.click();
          finish({ ok: true, status: 'clicked' });
        } catch {
          finish(fail('composer-error'));
        } finally {
          checking = false;
        }
      }

      const interval = setInterval(tick, 200);
      const timeout = setTimeout(() => finish(fail('timeout')), Math.max(0, deadline - Date.now()));
      window.addEventListener('pagehide', cancel);
      document.addEventListener('visibilitychange', tick);
      document.addEventListener('keydown', interrupt, true);
      document.addEventListener('beforeinput', edited, true);
      document.addEventListener('input', edited, true);
      chrome.storage.onChanged.addListener(revoked);
      tick();
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || claimed ||
        !['prompt-probe', 'fill-prompt'].includes(message?.type) || !temporaryPage()) return false;
    if (message?.type === 'prompt-probe') reply(token);
    if (message?.type !== 'fill-prompt' || message.token !== token) return false;
    claimed = true;
    run(message).then(reply, () => reply(fail('composer-error')));
    return true;
  });
})();
