const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: 'e2e',
  workers: 1,
  reporter: 'list',
  use: { baseURL: process.env.APP_URL || 'http://127.0.0.1:4460', locale: 'fr-FR' },
});
