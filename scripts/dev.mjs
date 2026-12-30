import { createServer } from 'vite';

// Bind the local API first. The proxy must point to this process, including
// when another checkout or a packaged build already owns the default port.
process.env.GITRAIL_DEV = '1';
const { serverReady } = await import('../server/index.mjs');
const target = await serverReady;
if (target) {
  const vite = await createServer({
    // The default config bundle is deleted after import, triggering node --watch.
    configLoader: 'runner',
    server: { proxy: { '/api': { target, changeOrigin: false } } },
  });
  await vite.listen();
  vite.printUrls();
}
