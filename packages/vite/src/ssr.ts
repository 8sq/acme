import path from "node:path";
import { loadEnv, type Plugin } from "vite";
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
// react-router-serve prefers `fetch` to the build, and passes it the socket.
const serverEntry = `
import { createNodeFetch, runtime } from "@acme/app/server";
import * as build from "virtual:react-router/server-build";

export * from "virtual:react-router/server-build";

const { publicOrigin } = runtime;
export const allowedActionOrigins =
  publicOrigin === null
    ? build.allowedActionOrigins
    : [...(build.allowedActionOrigins || []), new URL(publicOrigin).host];
export const fetch = createNodeFetch({ ...build, allowedActionOrigins });
`;

// Behind a TLS proxy Node sees http: page posts need PUBLIC_ORIGIN listed.
// Rate limits need the client's socket, which only `fetch` gets.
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

// Vite itself gives the server only VITE_* names, in import.meta.env.
export const createEnvFilesPlugin = (): Plugin => ({
  name: "acme:env-files",
  apply: "serve",
  config: ({ root = "", envDir }, { mode }) => {
    if (envDir === false) return;

    const envPath = path.resolve(root, envDir ?? "");
    const fileEnv = loadEnv(mode, envPath, "");
    for (const [name, value] of Object.entries(fileEnv)) {
      process.env[name] ??= value;
    }
  },
});

// loadEnvFile never overwrites a variable: the most specific file goes first,
// and a variable set before the run wins over every file.
export const createEnvFilesModule = (envPath: string) => `
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";

const directory = new URL(${JSON.stringify(envPath)}, pathToFileURL(process.argv[1]));
const mode = process.env.NODE_ENV === "production" ? "production" : "development";
for (const file of [\`.env.\${mode}.local\`, \`.env.\${mode}\`, ".env.local", ".env"]) {
  try {
    loadEnvFile(new URL(file, directory));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
`;
