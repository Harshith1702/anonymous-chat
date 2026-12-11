(() => {
  'use strict';
  const values = document.querySelectorAll('[data-unique-visitors]');
  const format = new Intl.NumberFormat();
  let loading = false;
  async function refresh(method = 'GET') {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch('/api/visitors', { method, credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('Visitor count unavailable');
      const data = await response.json();
      if (!Number.isSafeInteger(data.uniqueVisitors) || data.uniqueVisitors < 0) throw new Error('Invalid visitor count');
      values.forEach(value => { value.textContent = format.format(data.uniqueVisitors); });
    } catch {
      values.forEach(value => { value.textContent = '...'; });
    } finally { loading = false; }
  }
  refresh('POST');
  setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
})();
