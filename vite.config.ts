import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  const disableHmrAndWatch =
    process.env.DISABLE_HMR === 'true' || Boolean(process.env.K_SERVICE);

  return {
    plugins: [react(), tailwindcss()],
    optimizeDeps: {
      holdUntilCrawlEnd: false,
      include: [
        'react',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'react-dom',
        'react-dom/client',
        'react-router-dom',
        'clsx',
        'firebase/app',
        'firebase/auth',
        'firebase/firestore',
        'i18next',
        'lucide-react',
        'react-i18next',
        'sonner',
        'tailwind-merge',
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
