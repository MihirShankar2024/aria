import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  worker: {
    format: 'es',
  },
  // Basic Pitch must be pre-bundled: its runtime deps (@tonejs/midi, tfjs) ship CommonJS/UMD,
  // which a module worker can't load raw ("module is not defined").
  optimizeDeps: {
    include: ['@spotify/basic-pitch'],
  },
})
