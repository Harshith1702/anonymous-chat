const { defineConfig } = require('@playwright/test');
const useWorker = process.env.TEST_WORKER === '1';
const browser = process.env.TEST_BROWSER || 'edge';
const port = useWorker ? 4175 : Number(process.env.TEST_PORT || 4175);
module.exports = defineConfig({
  testDir: './tests', testMatch: '*.spec.js', timeout: 30000, workers: 1,
  use: { browserName: browser === 'edge' ? 'chromium' : browser, channel: browser === 'edge' ? 'msedge' : undefined, baseURL: 'http://127.0.0.1:' + port, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  webServer: {
    command: useWorker ? 'npx wrangler dev --env test --port 4175 --ip 127.0.0.1' : 'node rtrpServer.js',
    port,
    timeout: useWorker ? 120000 : 60000,
    env: { PORT: String(port) },
    reuseExistingServer: false
  },
  reporter: 'list'
});
