import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const {
  ACME_TEST_D1_DATABASE_ID: databaseId,
  CLOUDFLARE_ACCOUNT_ID: accountId,
  CLOUDFLARE_API_TOKEN: apiToken,
} = process.env;

// Given all three, d1-rest.test.ts also checks a real D1 against the binding.
const d1Rest =
  databaseId && accountId && apiToken
    ? { databaseId, accountId, apiToken }
    : null;

// Same compatibility date as the apps' wrangler.jsonc.
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: { compatibilityDate: "2026-10-12", d1Databases: ["DB"] },
    }),
  ],
  test: { provide: { d1Rest } },
});
