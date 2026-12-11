const { defineConfig } = require('@playwright/test');
const useWorker = process.env.TEST_WORKER === '1';
const useFirefox = process.env.TEST_BROWSER === 'firefox';
module.exports = defineConfig({
  testDir: './tests', testMatch: '*.spec.js', timeout: 30000, workers: 1,
  use: { browserName: useFirefox ? 'firefox' : 'chromium', channel: useFirefox ? undefined : 'msedge', baseURL: 'http://127.0.0.1:4175', screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  webServer: {
    command: useWorker ? 'npx wrangler dev --env test --port 4175 --ip 127.0.0.1' : 'node rtrpServer.js',
    port: 4175,
    timeout: useWorker ? 120000 : 60000,
    env: { PORT: '4175' },
    reuseExistingServer: false
  },
  reporter: 'list'
});
