import { defineConfig } from 'astro/config';

// Static site in dist/, served by the Worker through the ASSETS binding (wrangler.toml [assets]).
export default defineConfig({
  output: 'static',
  outDir: './dist',
});
