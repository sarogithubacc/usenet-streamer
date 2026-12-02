import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server proxy: the React UI talks to the Node backend's /api routes.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
});
