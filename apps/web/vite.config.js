import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const local = {
  host: '127.0.0.1',
  port: 5192,
  strictPort: true,
  cors: false,
  fs: { strict: true, deny: [
    '.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.local/**', '**/.env*', '**/apps/api/**',
  ] },
  headers: {
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  },
  proxy: {
    '/api': 'http://127.0.0.1:5092',
    '/uploads': 'http://127.0.0.1:5092',
  },
};
export default defineConfig({
  plugins: [react()],
  server: local,
  preview: local,
});
