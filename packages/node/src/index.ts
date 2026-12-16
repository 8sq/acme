/// <reference path="./globals.d.ts" />
import { parsePublicOrigin } from "./public-origin.ts";

// The dev server has no proxy in front, so a leftover setting must not apply.
const publicOrigin = __ACME_DEV_SERVER__
  ? null
  : parsePublicOrigin(process.env.PUBLIC_ORIGIN);

export const runtime = {
  name: "node",
  publicOrigin,
  env: process.env as Record<string, unknown>,
};
