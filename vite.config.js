import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

import { VitePWA } from 'vite-plugin-pwa'

process.env.VITE_APP_VERSION = process.env.VITE_APP_VERSION || '1.0.0';

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(process.env.VITE_APP_VERSION || 'dev'),
  },
  plugins: [
    react(), 
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      devOptions: { enabled: false },
      workbox: {
        globIgnores: ['**/node_modules/**/*', '**/assets/{jspdf.es.min,pdfExport,html2canvas.esm,backupManager}-*.js'],
        runtimeCaching: [{
          urlPattern: ({ sameOrigin, url }) => sameOrigin && /^\/assets\/(jspdf\.es\.min|pdfExport|html2canvas\.esm|backupManager)-[\w-]+\.js$/.test(url.pathname),
          handler: 'CacheFirst',
          options: { cacheName: 'optional-tools', expiration: { maxEntries: 20 } },
        }],
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true
      },
      manifest: {
        name: 'Ultra Dashboard 2',
        short_name: 'Ultra',
        description: 'Plataforma inteligente de estudos e simulados',
        theme_color: '#0f172a',
        background_color: '#020617',
        display: 'standalone',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
          }
        ]
      }
    })
  ],
  envPrefix: ['VITE_'],
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    minify: 'esbuild',
    chunkSizeWarningLimit: 1000,
    cssMinify: true,
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom', 'react-router-dom', 'zustand'],
          charts: ['recharts'],
          motion: ['framer-motion'],
          icons: ['lucide-react'],
          dates: ['date-fns'],
          firebase: ['firebase/app', 'firebase/auth', 'firebase/firestore', 'firebase/analytics'],
        },
      },
    },
  },

  // ─── VITEST ───────────────────────────────────────────────────────────────
  test: {
    // FIX 6: Transição para jsdom, libertando o acesso a APIs de browser (window, document)
    // requeridas imperativamente por ficheiros 'src/**/*.test.jsx' que testam componentes React.
    environment: 'jsdom',
    globals: true,
    maxWorkers: 2,
    include: ['src/**/*.test.js', 'src/**/*.test.jsx', 'src/**/*.spec.js', 'tests/**/*.test.js'],
    testTimeout: 20000,
    coverage: {
      provider: 'v8',
      include: [
        'src/engine/**',
        'src/utils/coachLogic.js',
        'src/utils/coach/**',
        'src/utils/simuladoReconciler.js',
        'src/utils/cloudSyncMerge.js',
      ],
    },
  },
  // ──────────────────────────────────────────────────────────────────────────
})

