import { defineConfig } from "vite";
import acme from "../../src/index.ts";

export default defineConfig({
  plugins: [
    acme({
      rateLimits: {
        search: {
          anonymous: { limit: 2, period: 60 },
          user: { limit: 5, period: 60 },
        },
        "create-tournament": { limit: 1, period: 10 },
        "auth-sign-up": { limit: 3, period: 10 },
      },
    }),
  ],
});
