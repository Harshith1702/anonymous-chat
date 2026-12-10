(() => {
  'use strict';
  const config = fetch('/site-config.json', { cache: 'no-store' }).then(async response => {
    if (!response.ok) throw new Error('Could not load security settings. Reload and try again.');
    return response.json();
  }).catch(() => ({ error: 'Could not load security settings. Reload and try again.' }));
  let apiReady;
  function loadApi() {
    if (apiReady) return apiReady;
    apiReady = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const timer = setTimeout(() => reject(new Error('Security check could not load. Check your connection and try again.')), 15000);
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.onload = () => { clearTimeout(timer); resolve(); };
      script.onerror = () => { clearTimeout(timer); apiReady = null; reject(new Error('Allow Cloudflare Turnstile to continue.')); };
      document.head.append(script);
    });
    return apiReady;
  }
  window.roomAccessCheck = async (form, action) => {
    const { turnstileSiteKey, error } = await config;
    if (error) throw new Error(error);
    if (!turnstileSiteKey) return ''; // Local development only; production config enables enforcement.
    await loadApi();
    const container = form.querySelector('.security-check');
    container.hidden = false;
    return new Promise((resolve, reject) => {
      let widget;
      const finish = (error, token) => {
        clearTimeout(timer);
        if (widget !== undefined) window.turnstile.remove(widget);
        container.hidden = true;
        form.closest('dialog').removeEventListener('close', cancelled);
        error ? reject(error) : resolve(token);
      };
      const cancelled = () => finish(new Error('Security check cancelled.'));
      const timer = setTimeout(() => finish(new Error('Security check timed out. Please try again.')), 120000);
      form.closest('dialog').addEventListener('close', cancelled, { once: true });
      widget = window.turnstile.render(container, {
        sitekey: turnstileSiteKey, action, theme: document.documentElement.dataset.theme || 'auto',
        callback: token => finish(null, token),
        'error-callback': () => { finish(new Error('Security check failed. Please try again.')); return true; },
        'expired-callback': () => finish(new Error('Security check expired. Please try again.')),
      });
    });
  };
})();
