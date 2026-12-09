import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '127.0.0.1',
    watch: { ignored: ['**/.claude/**', '**/shots/**'] },
  },
  optimizeDeps: {
    entries: ['index.html'],
    include: ['three'],
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
});
