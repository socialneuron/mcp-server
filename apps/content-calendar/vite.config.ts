import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  plugins: [viteSingleFile()],
  build: {
    outDir: process.env.OUT_DIR || 'dist',
    rollupOptions: {
      input: process.env.INPUT,
    },
  },
});
