import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// Tests run inside workerd with the bindings from wrangler.toml (local D1 included).
// TEST_MIGRATIONS lets tests apply migrations/ with applyD1Migrations().
// Assets: dist/ does not exist yet when CI runs the tests (test runs before build) and no test
// reads real assets (router tests use a fake ASSETS), so the binding serves an empty directory
// at one fixed, git-ignored path (no temp directory left behind per run).
const testAssets = resolve('.wrangler/test-assets');
mkdirSync(testAssets, { recursive: true });

export default defineConfig({
  test: {
    // Allow `?raw` CSS contract tests (e.g. ui-home-mobile.test.ts) without stubbing `.css?raw` to "".
    css: { include: [/\.css\?raw$/] },
  },
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        assets: { directory: testAssets },
        bindings: { TEST_MIGRATIONS: await readD1Migrations('migrations') },
      },
    })),
  ],
});
