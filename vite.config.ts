import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  cacheDir: '.runtime/client/vite-cache',
  build: { emptyOutDir: true, license: true },
});
