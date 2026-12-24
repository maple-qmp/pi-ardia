import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: resolve(__dirname, "src/extension"),
  base: "./",
  publicDir: false,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src/sidepanel"),
    },
  },
  build: {
    outDir: resolve(__dirname, "dist/ext"),
    emptyOutDir: false,
    sourcemap: false,
    target: "chrome116",
    rollupOptions: {
      input: {
        sidepanel: resolve(__dirname, "src/extension/sidepanel.html"),
      },
    },
  },
});
