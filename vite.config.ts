import { fileURLToPath, URL } from "node:url";
import { homedir } from "node:os";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import electron from "vite-plugin-electron/simple";
import { readEngineDiscovery } from "./electron/engineDiscovery";

const host = process.env.VITE_DEV_HOST;

/**
 * Serves the running engine's connection details to the dev server, so the app
 * is usable when its URL is opened in a plain browser (no Electron preload).
 * Dev only: the file is written by the main process and checked for liveness.
 */
function engineDiscoveryPlugin(): Plugin {
  return {
    name: "bloxmind-engine-discovery",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__bloxmind/engine", (request, response) => {
        void (async () => {
          const requestHost = String(request.headers.host ?? "");
          // Loopback only, and only through the dev server's own origin.
          if (
            request.method !== "GET" ||
            (requestHost !== "localhost:1420" &&
              requestHost !== "127.0.0.1:1420" &&
              requestHost !== "[::1]:1420")
          ) {
            response.statusCode = 403;
            response.end();
            return;
          }
          const info = await readEngineDiscovery(homedir());
          response.setHeader("content-type", "application/json");
          response.setHeader("cache-control", "no-store");
          if (!info) {
            response.statusCode = 503;
            response.end(JSON.stringify({ error: "The BloxMind engine is not running." }));
            return;
          }
          response.end(JSON.stringify(info));
        })();
      });
    },
  };
}

/**
 * Vendor packages that stay byte-identical across app releases, split into
 * their own chunks so an app update only invalidates the small app chunk.
 *
 * Deliberately not a catch-all: Rollup would then fold lazy-only dependencies
 * (Shiki languages, Settings' panels) into the eagerly loaded bundle and undo
 * the dynamic imports.
 */
const VENDOR_CHUNKS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["react-vendor", ["react", "react-dom", "scheduler"]],
  ["query-vendor", ["@tanstack/"]],
  ["effect-vendor", ["effect", "@effect/"]],
  ["analytics-vendor", ["posthog-js"]],
  ["icons-vendor", ["lucide-react"]],
  ["editor-vendor", ["lexical", "@lexical/"]],
];

function vendorChunkFor(id: string): string | undefined {
  const marker = "/node_modules/";
  const normalized = id.replace(/\\/g, "/");
  const index = normalized.lastIndexOf(marker);
  if (index === -1) return undefined;
  const packagePath = normalized.slice(index + marker.length);
  for (const [chunk, prefixes] of VENDOR_CHUNKS) {
    const matches = prefixes.some((prefix) =>
      prefix.endsWith("/")
        ? packagePath.startsWith(prefix)
        : packagePath === prefix || packagePath.startsWith(`${prefix}/`),
    );
    if (matches) return chunk;
  }
  return undefined;
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    engineDiscoveryPlugin(),
    electron({
      main: {
        entry: "electron/main.ts",
        vite: {
          build: {
            outDir: "dist-electron/main",
          },
        },
      },
      preload: {
        input: "electron/preload.ts",
        vite: {
          build: {
            outDir: "dist-electron/preload",
          },
        },
      },
    }),
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: vendorChunkFor,
      },
    },
  },
  // Keep the renderer port stable so the Electron main process can load it.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: { ignored: ["**/dist-electron/**"] },
  },
});
