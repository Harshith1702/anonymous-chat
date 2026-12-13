(() => {
  'use strict';
  let config;
  function getConfig() {
    config ??= fetch('/site-config.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) }).then(response => {
      if (!response.ok) throw new Error();
      return response.json();
    }).catch(() => {
      config = null;
      return { error: 'Could not load security settings. Check your connection and try again.' };
    });
    return config;
  }
  getConfig();
  let apiReady;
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
        delete window.openChatTurnstileReady;
        if (error) { script.remove(); apiReady = null; reject(error); }
        else resolve();
      };
      const failed = () => finish(new Error('The security check could not load.'));
      const timer = setTimeout(failed, 15000);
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
  // Warm the challenge script after the page settles so it is already cached when a dialog opens.
  // It is still rendered only after room details pass validation, and only when a site key is configured.
  function warmApi() {
    getConfig().then(({ turnstileSiteKey }) => {
      if (!turnstileSiteKey) return;
      loadApi().catch(() => { /* roomAccessCheck retries when the user submits. */ });
    });
  }
  if (document.readyState === 'complete') setTimeout(warmApi, 800);
  else window.addEventListener('load', () => setTimeout(warmApi, 800), { once: true });

  window.roomAccessCheck = async (form, action) => {
    const dialog = form.closest('dialog');
    const container = form.querySelector('.security-check');
    const showRetry = () => {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn-secondary';
      retry.textContent = 'Try again';
      retry.addEventListener('click', () => { if (dialog.open) form.requestSubmit(); });
      container.replaceChildren(retry);
      container.hidden = false;
    };
    const { turnstileSiteKey, error } = await getConfig();
    if (!dialog.open) throw new Error('Security check cancelled.');
    if (error) { showRetry(); throw new Error(error); }
    if (!turnstileSiteKey) { container.hidden = true; return ''; } // Local development only.
    const status = document.createElement('p');
    status.className = 'security-status';
    status.setAttribute('role', 'status');
    status.textContent = 'Loading the Cloudflare security check…';
    const host = document.createElement('div');
    container.replaceChildren(status, host);
    container.hidden = false;
    return new Promise((resolve, reject) => {
      let widget;
      let settled = false;
      const removeWidget = () => {
        if (widget === undefined) return;
        try { window.turnstile.remove(widget); }
        catch { host.replaceChildren(); }
      };
      const finish = (error, token) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        dialog.removeEventListener('close', cancelled);
        removeWidget();
        if (error && dialog.open) showRetry();
        else { container.hidden = true; container.replaceChildren(); }
        error ? reject(error) : resolve(token);
      };
      const cancelled = () => finish(new Error('Security check cancelled.'));
      const timer = setTimeout(() => finish(new Error('The security check timed out. Check your connection or try another network.')), 30000);
      dialog.addEventListener('close', cancelled, { once: true });
      loadApi().then(() => {
        if (settled) return;
        status.textContent = 'Complete the security check below to continue.';
        widget = window.turnstile.render(host, {
          sitekey: turnstileSiteKey, action, theme: document.documentElement.dataset.theme || 'auto',
          size: host.getBoundingClientRect().width < 300 ? 'compact' : 'normal',
          retry: 'never',
          callback: token => finish(null, token),
          'error-callback': code => {
            const message = String(code) === '110200'
              ? 'The security check is not configured for this domain.'
              : 'Cloudflare could not complete the security check. Check your connection and try again.';
            finish(new Error(message));
            return true;
          },
          'expired-callback': () => finish(new Error('The security check expired. Please try again.')),
          'timeout-callback': () => finish(new Error('The security check timed out. Please try again.')),
        });
        if (settled) removeWidget();
      }).catch(() => finish(new Error('The security check could not load. Check that your browser and network allow Cloudflare Turnstile.')));
    });
  };
})();
