/// <reference types="vitest" />
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { localFirstBuild } from './localBuild.js';

// `npm run build:pages` builds with --mode pages: assets are served from /outboxrelay/ on
// GitHub Pages and the client uses the in-browser demo and workspace instead of the Express API.
export default defineConfig(({ mode }) => {
  const isPagesBuild = mode === 'pages';
  const env = loadEnv(mode, process.cwd(), '');

  return {
    plugins: [
      react(),
      // The Pages build is a local-first app: a Content-Security-Policy with no external hosts,
      // a web app manifest and an offline service worker.
      ...(isPagesBuild
        ? [localFirstBuild({
            base: '/outboxrelay/',
            id: 'outboxrelay',
            name: 'OutboxRelay',
            description: 'Inspect dead-letter files and plan retry and lease settings in this browser.',
          })]
        : []),
    ],
    base: isPagesBuild ? '/outboxrelay/' : '/',
    // Fonts stay files, never data: URIs, so the policy can forbid data: fonts.
    build: { assetsInlineLimit: isPagesBuild ? 0 : undefined },
    define: {
      'import.meta.env.VITE_DEMO_MODE': JSON.stringify(isPagesBuild ? 'true' : 'false'),
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          // Override with VITE_API_TARGET (env var or client/.env.local) for a non-default server port.
          target: env.VITE_API_TARGET || 'http://localhost:4003',
          changeOrigin: true,
        },
      },
    },
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
    },
  };
});
