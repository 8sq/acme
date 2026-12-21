import { resolveRateLimits } from "@acme/shared/rate-limits";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import {
  defineConfig,
  type TestProjectInlineConfiguration,
} from "vitest/config";

const serverTests = "src/server/**/*.test.ts";
// Every other test runs once per database.
const include = ["src/**/*.test.ts"];
const exclude = [serverTests];
const rateLimits = resolveRateLimits({
  "test-plain": { limit: 2, period: 60 },
  "test-tiers": {
    anonymous: { limit: 1, period: 10 },
    user: { limit: 2, period: 60 },
  },
  "test-members": { user: { limit: 1, period: 60 } },
  "test-guests": { anonymous: { limit: 1, period: 60 } },
  default: { skip: ["/hooks/*"] },
});
// What @acme/vite stamps in an app.
const define = {
  __ACME_DATABASES__: JSON.stringify(["default", "audit"]),
  __ACME_APP_MAJOR__: "1",
  __ACME_DEV_SERVER__: "true",
  __ACME_NAME__: JSON.stringify("app"),
  __ACME_RATE_LIMITS__: JSON.stringify(rateLimits),
};
const postgresUrl = process.env.ACME_TEST_POSTGRES_URL;

// Defined only when a server is given, so `pnpm test` needs no Postgres.
const postgres: TestProjectInlineConfiguration[] = postgresUrl
  ? [
      {
        define,
        test: {
          name: "node:postgres",
          include,
          exclude,
          globalSetup: ["testing/postgres-cleanup.ts"],
          setupFiles: [
            "testing/postgres-database.ts",
            "testing/rate-limits-node.ts",
          ],
          provide: { database: "postgres" },
        },
      },
    ]
  : [];

export default defineConfig({
  test: {
    projects: [
      { define, test: { name: "node", include: [serverTests] } },
      {
        define,
        test: {
          name: "node:sqlite",
          include,
          exclude,
          // Each connection to `:memory:` opens its own database.
          env: {
            DEFAULT_DATABASE_URL: "sqlite::memory:",
            AUDIT_DATABASE_URL: "sqlite::memory:",
          },
          setupFiles: ["testing/rate-limits-node.ts"],
          provide: { database: "sqlite" },
        },
      },
      {
        define,
        // Same compatibility date as the apps' wrangler.jsonc.
        plugins: [
          cloudflareTest({
            miniflare: {
              compatibilityDate: "2026-10-12",
              compatibilityFlags: ["nodejs_compat"],
              d1Databases: ["DEFAULT_DB", "AUDIT_DB"],
            },
          }),
        ],
        test: {
          name: "workerd:d1",
          include,
          exclude,
          setupFiles: ["testing/rate-limits.ts"],
          provide: { database: "d1" },
        },
      },
      ...postgres,
    ],
  },
});
