import { defineConfig } from 'vite';

// base './': the build runs from any folder, a GitHub Pages project site included.
// The chunk limit fits three, That Open components and fragments in one bundle.
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 6000 },
});
