import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@levacy/core': fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url)) } },
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:4000', changeOrigin: false } } },
  build: { outDir: 'dist', sourcemap: false },
});
