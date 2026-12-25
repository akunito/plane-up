/**
 * Unit tests for the fork's own logic (APLANE-12). Run: `pnpm --filter web test`.
 * Same path aliases as the app (tsconfig paths + the Next.js compat shims), no
 * react-router plugin — tests import modules directly.
 */
import path from "node:path";
import tsconfigPaths from "vite-tsconfig-paths";
import { defineConfig } from "vitest/config";

const REAL_EDITOR = "tests/unit/**/*.real-editor.test.tsx";

export default defineConfig({
  plugins: [tsconfigPaths({ projects: [path.resolve(__dirname, "tsconfig.json")] })],
  resolve: {
    alias: {
      "next/link": path.resolve(__dirname, "app/compat/next/link.tsx"),
      "next/navigation": path.resolve(__dirname, "app/compat/next/navigation.ts"),
      "next/script": path.resolve(__dirname, "app/compat/next/script.tsx"),
    },
    dedupe: ["react", "react-dom", "@headlessui/react"],
  },
  test: {
    environment: "jsdom",
    setupFiles: ["tests/unit/setup.ts"],
    restoreMocks: true,
    projects: [
      { extends: true, test: { name: "unit", include: ["tests/unit/**/*.test.{ts,tsx}"], exclude: [REAL_EDITOR] } },
      {
        // Node would load the CommonJS builds of some packages, and with them a second copy of ProseMirror. Not for all
        // tests: it makes importing the app three times slower.
        extends: true,
        resolve: { mainFields: ["module", "main"] },
        test: {
          name: "real-editor",
          include: [REAL_EDITOR],
          server: { deps: { inline: [/tiptap/, /prosemirror/, /tippy/] } },
        },
      },
    ],
  },
});
