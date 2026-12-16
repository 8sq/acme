import type { Plugin } from "vite";
import { isWorkerd } from "./utils.ts";

// Unset or empty means localhost; a container sets 0.0.0.0 to be reachable.
const { DEVSERVER_HOST: devServerHost } = process.env;

export const createSsrPlugin = (): Plugin => ({
  name: "acme:ssr",
  config: () => ({
    server: { host: devServerHost === "" ? undefined : devServerHost },
    ssr: {
      // Bundling breaks better-sqlite3. Node only: the Cloudflare plugin
      // refuses `external`.
      external: isWorkerd ? [] : ["better-sqlite3", "pg"],
      // Bundled so apps need not depend on what @acme/app/server imports.
      noExternal: ["isbot", "openid-client", "oauth4webapi", "jose"],
    },
  }),
});

const serverEntryId = "virtual:acme/server";
const resolvedServerEntryId = `\0${serverEntryId}`;

// React Router exports `false` when the app allows no origins.
const serverEntry = `
import { runtime } from "@acme/app/server";
import * as build from "virtual:react-router/server-build";

export * from "virtual:react-router/server-build";

const { publicOrigin } = runtime;
export const allowedActionOrigins =
  publicOrigin === null
    ? build.allowedActionOrigins
    : [...(build.allowedActionOrigins || []), new URL(publicOrigin).host];
`;

// Node sees http in `request.url` behind a TLS proxy, so React Router would
// refuse every page post without PUBLIC_ORIGIN in its list.
export const createServerEntryPlugin = (): Plugin => ({
  name: "acme:server-entry",
  apply: "build",
  config: () => {
    if (isWorkerd) return;

    const build = { rolldownOptions: { input: { index: serverEntryId } } };
    return { environments: { ssr: { build } } };
  },
  resolveId: (id) => (id === serverEntryId ? resolvedServerEntryId : null),
  load: (id) => (id === resolvedServerEntryId ? serverEntry : null),
});
