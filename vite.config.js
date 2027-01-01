import { defineConfig } from 'vite';

// base relative : le même build sert pour le site et pour l'APK (Capacitor).
export default defineConfig({
  base: './',
  // MapLibre charge son worker par URL : on l'exclut du pré-bundling de Vite (sinon « Outdated Optimize Dep »).
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['maplibre-gl'] },
  build: { target: 'es2020', chunkSizeWarningLimit: 2500 },
  server: { host: '127.0.0.1', port: 5174 },
});
