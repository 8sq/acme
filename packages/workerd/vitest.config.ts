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

// Stands in for the static assets of a built app.
const serveAsset = (request: { url: string }) => {
  const isAsset = new URL(request.url).pathname === "/logo.svg";
  return isAsset ? new Response("logo") : new Response(null, { status: 404 });
};

// Same compatibility date as the apps' wrangler.jsonc.
export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: "2026-10-12",
        d1Databases: ["DB"],
        serviceBindings: { ASSETS: serveAsset },
      },
    }),
  ],
  define: {
    __ACME_DEV_SERVER__: "false",
    __ACME_RATE_LIMITS__: JSON.stringify({
      default: { tiers: {}, skip: ["/echo"] },
    }),
  },
  test: { provide: { d1Rest } },
});
