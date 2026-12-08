import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { preact } from '@preact/preset-vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import { readCargoPackage } from './scripts/cargo-package.mjs';
import { daisyUIStyles } from './scripts/daisyui.ts';

// The single source of the product name is productName in tauri.conf.json.
// Vite substitutes it for %VITE_APP_NAME% in index.html,
// and the frontend reads it directly from the same JSON (src/brand.ts).
const { productName } = JSON.parse(
  readFileSync(new URL('./src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
) as { productName: string };

export default defineConfig({
  plugins: [daisyUIStyles(), preact(), tailwindcss()],
  define: {
    'import.meta.env.VITE_APP_NAME': JSON.stringify(productName),
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(readCargoPackage().version),
  },
  build: {
    // The desktop build loads its frontend assets locally, so the
    // 500 kB default limit tuned for network delivery does not apply here.
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      input: {
        app: fileURLToPath(new URL('./index.html', import.meta.url)),
        tray: fileURLToPath(new URL('./tray.html', import.meta.url)),
      },
      output: {
        codeSplitting: {
          groups: [
            // Keep the runtime, embedded fallback dictionaries and syntax engine independently cacheable.
            { name: 'preact-vendor', test: /[\\/]node_modules[\\/](?:preact)[\\/]/ },
            { name: 'locales', test: /[\\/]src-tauri[\\/]resources[\\/]locales[\\/][^\\/]+\.json$/ },
            {
              name: 'syntax-highlighter',
              test: /[\\/](?:node_modules[\\/]highlight\.js[\\/]|src[\\/]highlight\.ts$)/,
            },
          ],
        },
      },
    },
  },
});
