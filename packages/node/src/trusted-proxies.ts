/// <reference path="./globals.d.ts" />
import { parseTrustedProxies } from "./client-address.ts";

// The dev server has no proxy in front, so a leftover setting must not apply.
export const trustedProxies = parseTrustedProxies(
  __ACME_DEV_SERVER__ ? "" : process.env.TRUSTED_PROXIES,
);
