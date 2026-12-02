import { cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// pdf.js fetches these by URL at run time (see public/src/lib/pdfDocument.js), so the
// bundler never sees them: character maps and fonts for documents that embed none,
// colour profiles, and the decoders for scanned pages.
const PDFJS_RUNTIME_ASSETS = ["cmaps", "standard_fonts", "wasm", "iccs"];

function copyPdfjsAssets() {
  return {
    name: "oyster-copy-pdfjs-assets",
    apply: "build",
    closeBundle() {
      for (const directory of PDFJS_RUNTIME_ASSETS) {
        cpSync(
          fileURLToPath(new URL(`./node_modules/pdfjs-dist/${directory}`, import.meta.url)),
          fileURLToPath(new URL(`./dist/pdfjs/${directory}`, import.meta.url)),
          { recursive: true },
        );
      }
    },
  };
}

export default defineConfig({
  root: "public",
  publicDir: "pwa",
  plugins: [svelte(), copyPdfjsAssets()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: false,
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
  },
});
