(() => {
  'use strict';
  let config;
  function getConfig() {
    config ??= fetch('/site-config.json', { cache: 'no-store', signal: AbortSignal.timeout(3000) }).then(response => {
      if (!response.ok) throw new Error();
      return response.json();
    }).catch(() => {
      config = null;
      return { error: 'Could not load security settings. Check your connection and try again.' };
    });
    return config;
  }
  let apiReady, cancelLoad;
  function loadApi() {
    if (window.turnstile?.render) return Promise.resolve();
    if (apiReady) return apiReady;
    apiReady = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let finished = false;
      const finish = error => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cancelLoad = null;
        delete window.openChatTurnstileReady;
        if (error) { script.remove(); apiReady = null; reject(error); }
        else resolve();
      };
      const failed = () => finish(new Error('The security check could not load.'));
      cancelLoad = failed;
      const timer = setTimeout(failed, 8000);
      window.openChatTurnstileReady = () => {
        if (window.turnstile?.render) finish();
        else finish(new Error('The security check could not start. Please try again.'));
      };
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=openChatTurnstileReady';
      script.onerror = failed;
      document.head.append(script);
    });
    return apiReady;
  }
  getConfig().then(({ turnstileSiteKey }) => {
    if (turnstileSiteKey) loadApi().catch(() => { /* Opening a form retries the load. */ });
  });

  const checks = new WeakMap();
  const MAX_TOKEN_AGE = 240000; // Leave a minute of the five-minute lifetime for delivery.
  const MAX_WAIT = 2500; // Reserve at least 500 ms for server verification.
  const SLOW = 'The security check is taking longer than usual. Wait for it to finish or try again.';
  const INTERACTIVE = 'Finish the check, then submit again.';

  function showRetry(form, action, container) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.dataset.retry = '';
    retry.className = 'btn-secondary';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => {
      if (!form.closest('dialog').open || form.hasAttribute('aria-busy')) return;
      cancelLoad?.();
      start(form, action);
      form.requestSubmit();
    });
    container.append(retry);
    container.hidden = false;
  }

  function start(form, action) {
    checks.get(form)?.dispose();
    const dialog = form.closest('dialog');
    const container = form.querySelector('.security-check');
    const host = document.createElement('div');
    const status = document.createElement('p');
    status.className = 'security-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    container.replaceChildren(status, host);
    container.hidden = true;

    let resolve, widget, cleanupTimer;
    const check = {
      action, pending: true, interactive: false, delayed: false, dispose,
      ready: new Promise(done => { resolve = done; }),
    };
    checks.set(form, check);
    const active = () => checks.get(form) === check && dialog.open;
    const message = text => {
      status.hidden = false;
      status.textContent = text;
      container.hidden = false;
    };
    function removeWidget() {
      if (widget === undefined) return;
      try { window.turnstile.remove(widget); } catch { host.replaceChildren(); }
      widget = undefined;
    }
    function dispose() {
      if (checks.get(form) !== check) return;
      checks.delete(form);
      clearTimeout(cleanupTimer);
      dialog.removeEventListener('close', dispose);
      check.pending = false;
      resolve({ error: 'Security check cancelled.' });
      removeWidget();
      container.replaceChildren();
      container.hidden = true;
    }
    function finish(result) {
      if (!check.pending || !active()) return;
      check.pending = false;
      check.finishedAt = Date.now();
      clearTimeout(cleanupTimer);
      removeWidget();
      cleanupTimer = setTimeout(dispose, MAX_TOKEN_AGE);
      container.hidden = true;
      if (check.delayed) {
        const error = form.querySelector('.form-error');
        if ([SLOW, INTERACTIVE].includes(error.textContent)) error.textContent = '';
        container.replaceChildren(status);
        message(result.error || 'Security check complete. Submit the form to continue.');
        if (result.error) {
          check.failed = true;
          showRetry(form, action, container);
        }
      }
      resolve(result);
    }
    dialog.addEventListener('close', dispose, { once: true });
    // This cleanup is only for an abandoned background widget. It never locks the form.
    cleanupTimer = setTimeout(dispose, MAX_TOKEN_AGE);
    getConfig().then(async ({ turnstileSiteKey, error }) => {
      if (!active()) return;
      if (error) return finish({ error });
      if (!turnstileSiteKey) return finish({ token: '' }); // Local development.
      await loadApi();
      if (!active()) return;
      container.hidden = false;
      widget = window.turnstile.render(host, {
        sitekey: turnstileSiteKey, action, theme: document.documentElement.dataset.theme || 'auto',
        size: host.getBoundingClientRect().width < 300 ? 'compact' : 'normal',
        appearance: 'interaction-only', retry: 'never', 'response-field': false,
        'before-interactive-callback': () => {
          if (!active() || !check.pending) return;
          check.interactive = true;
          message('Complete the Cloudflare check below to continue.');
          if (form.hasAttribute('aria-busy')) host.scrollIntoView({ block: 'nearest' });
        },
        callback: token => finish(token ? { token } : { error: 'Security check failed. Please try again.' }),
        'error-callback': code => {
          finish({ error: String(code) === '110200'
            ? 'The security check is not configured for this domain.'
            : 'Cloudflare could not complete the security check. Please try again.' });
          return true;
        },
        'expired-callback': () => finish({ error: 'Security check expired. Please try again.' }),
        'timeout-callback': () => finish({ error: 'Security check timed out. Please try again.' }),
      });
      if (!check.pending) removeWidget();
    }).catch(() => finish({ error: 'The security check could not load. Check your connection and try again.' }));
    return check;
  }

  window.prepareRoomAccess = start;
  window.roomAccessCheck = async (form, action, submittedAt = performance.now()) => {
    const dialog = form.closest('dialog');
    if (!dialog.open) throw new Error('Security check cancelled.');
    const container = form.querySelector('.security-check');
    container.querySelector('button[data-retry]')?.remove();
    let check = checks.get(form);
    if (!check || check.failed || check.action !== action || (!check.pending && Date.now() - check.finishedAt >= MAX_TOKEN_AGE)) {
      check = start(form, action);
    }
    const wait = Math.max(0, MAX_WAIT - (performance.now() - submittedAt));
    let timer;
    const result = await Promise.race([
      check.ready,
      new Promise(done => { timer = setTimeout(() => done(null), wait); }),
    ]);
    clearTimeout(timer);
    if (!dialog.open || checks.get(form) !== check) throw new Error('Security check cancelled.');
    if (result) {
      check.dispose(); // Tokens are single-use, including when the final request fails.
      if (!result.error) return result.token;
    } else {
      // Release the form while a slow or interactive challenge finishes. Never submit late.
      check.delayed = true;
      if (check.interactive) throw new Error(INTERACTIVE);
    }
    showRetry(form, action, container);
    throw new Error(result?.error || SLOW);
  };
})();
