import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {defineConfig, type Plugin} from 'vite';

function finopsPwaBuildPlugin(): Plugin {
  return {
    name: 'finops-pwa-sw-stamp',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve(process.cwd(), 'dist');
      const swPath = path.join(distDir, 'sw.js');
      const indexPath = path.join(distDir, 'index.html');
      if (!fs.existsSync(swPath)) return;

      const baseShellAssets = [
        '/manifest.webmanifest',
        '/offline.html',
        '/icons/icon.svg',
        '/icons/favicon-32x32.png',
        '/icons/apple-touch-icon.png',
        '/icons/icon-192x192.png',
        '/icons/icon-512x512.png',
        '/icons/icon-maskable-192x192.png',
        '/icons/icon-maskable-512x512.png',
      ];

      const entryAssets: string[] = [];
      if (fs.existsSync(indexPath)) {
        const html = fs.readFileSync(indexPath, 'utf8');
        const assetRegex = /(?:href|src)="(\/assets\/[^"?#]+\.(?:js|css))"/g;
        let match: RegExpExecArray | null;
        while ((match = assetRegex.exec(html)) !== null) {
          entryAssets.push(match[1]);
        }
      }

      const precacheList = Array.from(new Set([...baseShellAssets, ...entryAssets]));
      const hash = crypto.createHash('sha256');
      hash.update(JSON.stringify(precacheList));

      const manifestPath = path.join(distDir, 'manifest.webmanifest');
      if (fs.existsSync(manifestPath)) {
        hash.update(fs.readFileSync(manifestPath));
      }
      const offlinePath = path.join(distDir, 'offline.html');
      if (fs.existsSync(offlinePath)) {
        hash.update(fs.readFileSync(offlinePath));
      }

      const buildVersion = `v${hash.digest('hex').slice(0, 12)}`;
      let swContent = fs.readFileSync(swPath, 'utf8');
      swContent = swContent.replace('__FINOPS_SW_VERSION__', buildVersion);
      swContent = swContent.replace(
        /\/\* __FINOPS_PRECACHE_ASSETS__ \*\/ \[[\s\S]*?\]/,
        JSON.stringify(precacheList, null, 2)
      );
      fs.writeFileSync(swPath, swContent, 'utf8');
    },
  };
}

export default defineConfig(() => {
  const disableHmrAndWatch =
    process.env.DISABLE_HMR === 'true' || Boolean(process.env.K_SERVICE);

  return {
    plugins: [react(), tailwindcss(), finopsPwaBuildPlugin()],
    optimizeDeps: {
      holdUntilCrawlEnd: true,
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom',
        'react-dom/client',
        'react-router-dom',
        'clsx',
        'date-fns',
        'date-fns/locale',
        'firebase/analytics',
        'firebase/app',
        'firebase/auth',
        'firebase/firestore',
        'firebase/functions',
        'firebase/performance',
        'firebase/storage',
        '@hookform/resolvers/zod',
        'html-to-image',
        'i18next',
        'idb',
        'jspdf',
        'jspdf-autotable',
        'jsqr',
        'lucide-react',
        'motion/react',
        'papaparse',
        'qrcode.react',
        'react-hook-form',
        'react-i18next',
        'react-to-print',
        'recharts',
        'sonner',
        'tailwind-merge',
        'xlsx',
        'zod'
      ],
      entries: [
        './index.html'
      ],
      exclude: [
        'firebase-admin'
      ]
    },
    resolve: {
      alias: {
        '@': path.resolve(process.cwd(), './src'),
      },
      dedupe: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        '@dnd-kit/core',
        '@dnd-kit/sortable',
        '@dnd-kit/utilities'
      ],
    },
    build: {
      chunkSizeWarningLimit: 1200,
      reportCompressedSize: false,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom', 'react-router-dom'],
            'vendor-firebase': ['firebase/app', 'firebase/auth', 'firebase/firestore', 'firebase/functions'],
            'vendor-charts': ['recharts'],
            'vendor-lucide': ['lucide-react'],
            'vendor-motion': ['motion'],
            'vendor-jspdf': ['jspdf', 'html2canvas'],
            'vendor-excel': ['xlsx']
          }
        }
      }
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR or K_SERVICE env var.
      hmr: !disableHmrAndWatch,
      // Disable file watching when DISABLE_HMR or K_SERVICE is active to save CPU/RAM during pre-warming and agent edits.
      watch: disableHmrAndWatch ? null : {},
    },
  };
});
