import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { SPLASH_INIT_SCRIPT } from './src/lib/splash';
import { THEME_INIT_SCRIPT } from './src/lib/theme';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shimDir = path.resolve(__dirname, 'src/spa/next-shims');
const outDir = path.resolve(__dirname, 'dist-spa');

function renameSpaHtmlToIndex(): Plugin {
  return {
    name: 'rename-spa-html-to-index',
    closeBundle() {
      const from = path.join(outDir, 'spa.html');
      const to = path.join(outDir, 'index.html');
      if (fs.existsSync(from)) {
        fs.renameSync(from, to);
      }
    },
  };
}

function desktopAppearance(): Plugin {
  const fileName = 'assets/desktop-appearance.js';
  return {
    name: 'desktop-appearance',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName,
        source: `${THEME_INIT_SCRIPT}\n${SPLASH_INIT_SCRIPT}`,
      });
    },
    transformIndexHtml: () => [
      {
        tag: 'script',
        attrs: { src: `/${fileName}` },
        injectTo: 'head-prepend',
      },
    ],
  };
}

/**
 * Static desktop SPA build of `apps/web`, producing `dist-spa/` served directly by the
 * API server (or Tauri 2 `frontendDist`) without requiring a separate `next-web-server`
 * Node.js process (-170 MB RAM on desktop).
 */
export default defineConfig({
  root: __dirname,
  publicDir: path.resolve(__dirname, 'public'),
  plugins: [react(), desktopAppearance(), renameSpaHtmlToIndex()],
  define: {
    'process.env.NEXT_PUBLIC_API_URL': JSON.stringify('/api'),
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(__dirname, 'src') },
      { find: 'next/navigation', replacement: path.join(shimDir, 'navigation.ts') },
      { find: 'next/link', replacement: path.join(shimDir, 'link.tsx') },
      { find: 'next/dynamic', replacement: path.join(shimDir, 'dynamic.tsx') },
      { find: 'next/image', replacement: path.join(shimDir, 'image.tsx') },
    ],
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      input: {
        index: path.resolve(__dirname, 'spa.html'),
      },
    },
  },
});
