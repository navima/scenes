import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

const root = import.meta.dirname;

export default defineConfig({
  main: {
    build: { rollupOptions: { input: { index: resolve(root, "src/main/index.ts") } } },
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          control: resolve(root, "src/preload/control.ts"),
          display: resolve(root, "src/preload/display.ts"),
        },
        // Sandboxed preload scripts must be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(root, "src/renderer"),
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          control: resolve(root, "src/renderer/control.html"),
          display: resolve(root, "src/renderer/display.html"),
        },
      },
    },
  },
});
