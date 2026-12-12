import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Only exists inside the Workers runtime; folio-api's tests run in Node.
      "cloudflare:workers": fileURLToPath(
        new URL("./workers/folio-api/src/testing/cloudflareWorkers.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "node",
  },
});
