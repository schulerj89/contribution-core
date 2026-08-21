import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // GitHub Pages serves from /<repo>/, so the built app needs a subpath base.
  // Read from the environment rather than hardcoded: dev, e2e and the
  // benchmark all run at the root, and a baked-in base would break all three.
  base: process.env['PAGES_BASE'] ?? '/',
  server: { port: 5173 },
  build: { sourcemap: true, target: 'es2022' },
});
