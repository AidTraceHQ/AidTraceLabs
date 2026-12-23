import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { waitForApi } from './scripts/wait-for-api';

const apiTarget = process.env.API_PROXY_TARGET || 'http://localhost:3001';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'aidtrace-api-readiness',
      configureServer: () => waitForApi(apiTarget),
    },
  ],
  base: './',
  server: {
    strictPort: true,
    proxy: {
      '/api': {
        target: apiTarget,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      maxParallelFileOps: 128,
    },
  },
});
