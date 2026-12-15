// Run after building the SPA, in an isolated release copy only.
import { writeFile } from 'node:fs/promises';
const api = new URL(process.argv[2]);
if (api.protocol !== 'https:' || api.origin !== process.argv[2] || !api.hostname.includes('.')) {
  throw new Error('Expected the verified HTTPS API origin');
}
const config = {
  framework: 'vite',
  installCommand: 'npm ci',
  buildCommand: 'npm run build --workspace=apps/web',
  outputDirectory: 'apps/web/dist',
  headers: [{ source: '/(.*)', headers: [
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
  ] }],
  rewrites: [
    ...['api', 'uploads'].map(prefix => ({
      source: '/' + prefix + '/:path*', destination: api.origin + '/' + prefix + '/:path*',
    })),
    { source: '/((?!api(?:/|$)|uploads(?:/|$)|assets/|favicon[.]svg).*)', destination: '/index.html' },
  ],
};
await writeFile('vercel.json', JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
