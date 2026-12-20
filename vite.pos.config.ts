// The till's own build (npm run build:pos): pos.html becomes dist-pos/index.html, with pos/public beside it.
// No timestamps or machine values, as in the app build.
import { cpSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type PluginOption, type ProxyOptions } from "vite";

function tillFiles(): PluginOption {
  return {
    name: "till-files",
    // Dev: the same fonts and favicon the build copies, served from the app's public/.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        if (!/^\/(fonts\/[\w.-]+\.woff2|favicon\.svg)$/.test(path)) return next();
        res.setHeader("content-type", path.endsWith(".svg") ? "image/svg+xml" : "font/woff2");
        res.end(readFileSync(join("public", path)));
      });
    },
    closeBundle() {
      renameSync(join("dist-pos", "pos.html"), join("dist-pos", "index.html"));
      cpSync(join("public", "fonts"), join("dist-pos", "fonts"), { recursive: true });
      cpSync(join("public", "favicon.svg"), join("dist-pos", "favicon.svg"));
    },
  };
}

// The Worker writes the verify URL with the host it was asked on, which through the proxy is production's. The till
// follows only its own origin, so without this rewrite a local run never sees a payment.
const api: ProxyOptions = {
  target: "https://spendrr.app",
  changeOrigin: true,
  selfHandleResponse: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (out) => out.removeHeader("accept-encoding"));
    proxy.on("proxyRes", (from, req, to) => {
      const chunks: Buffer[] = [];
      from.on("data", (chunk: Buffer) => chunks.push(chunk));
      from.on("end", () => {
        const own = `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers.host}`;
        const body = Buffer.concat(chunks).toString().replaceAll("https://spendrr.app/api/lnurlp/verify/", `${own}/api/lnurlp/verify/`);
        to.writeHead(from.statusCode ?? 502, { "content-type": from.headers["content-type"] ?? "application/json", "cache-control": "no-store" });
        to.end(body);
      });
    });
  },
};

export default defineConfig({
  plugins: [react(), tillFiles()],
  publicDir: "pos/public",
  define: {
    __NETWORK__: JSON.stringify("bitcoin"),
    __REGTEST_ARK_URL__: JSON.stringify(""),
    __REGTEST_ESPLORA_URL__: JSON.stringify(""),
  },
  // Dev only: the till's few read paths answered by production, as on pos.spendrr.app.
  server: { proxy: { "/api": api } },
  build: { outDir: "dist-pos", rollupOptions: { input: { pos: "pos.html" } } },
});
