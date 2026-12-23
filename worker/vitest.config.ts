import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          DEFAULT_REPOS: "openeuler/opensource-intern",
          DEFAULT_INTERVAL_SEC: "120",
          AUTO_START: "0",
          ADMIN_TOKEN: "test-admin-secret-token",
        },
      },
    }),
  ],
});
