import { env } from "cloudflare:workers";

export const runtime = {
  name: "workerd",
  env: env as Record<string, unknown>,
};
