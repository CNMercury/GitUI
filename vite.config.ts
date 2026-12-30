import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Avoid scanning demo repositories and previous test sandboxes on cold starts.
  optimizeDeps: { entries: ['index.html'] },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    cors: false,
    watch: {
      ignored: ['**/.*-sandbox/**', '**/.gitrail/**', '**/.chrome-*/**', '**/demo-repo/**',
        '**/demo-origin.git/**', '**/build-exe/**', '**/release/**'],
    },
  },
  build: { outDir: 'dist', sourcemap: false },
});
