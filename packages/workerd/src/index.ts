import { env } from "cloudflare:workers";

export const runtime = {
  name: "workerd",
  // Workers see the public URL in `request.url`, so they need no setting.
  publicOrigin: null as string | null,
  env: env as Record<string, unknown>,
};
