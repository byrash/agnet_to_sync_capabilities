import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/ui'),
  plugins: [react(), tailwindcss()],
  build: { outDir: resolve(import.meta.dirname, 'dist/ui'), emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:5179' } },
});
