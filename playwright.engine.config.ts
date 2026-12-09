import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/browser-engine',
  timeout: 45000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    browserName: 'chromium',
    headless: true,
    launchOptions: process.env.WEB_TEST_CHROMIUM ? { executablePath: process.env.WEB_TEST_CHROMIUM, args: ['--no-sandbox'] } : {},
  },
  webServer: {
    command: 'npm start -- --host 127.0.0.1 --web-port 4173 --engine-port 4174',
    url: 'http://127.0.0.1:4173/readyz',
    reuseExistingServer: false,
    timeout: 30000,
    env: { ...process.env },
  },
  reporter: 'list',
});
