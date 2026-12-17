import { readEnv } from "./utils.ts";

// Undocumented D1 limit, measured: longer names get API error 7400.
const maxD1NameLength = 255;

export const getD1Binding = (name: string) => {
  return `${name.toUpperCase()}_DB`;
};

// `<worker>-<name>`, not wrangler's `<worker>-<binding>`: a re-created preview
// Worker reconnects to its database by name, and `migrate` can find it.
export const getD1Databases = (
  names: readonly string[],
  configName: string,
) => {
  if (names.length === 0) return [];

  const worker = readEnv("ACME_WORKER_NAME", configName);
  if (worker === "") {
    throw new Error("databases need a Worker name or ACME_WORKER_NAME");
  }

  return names.map((name) => {
    const databaseName = `${worker}-${name}`;
    if (databaseName.length > maxD1NameLength) {
      const message = `D1 database "${databaseName}" for Worker "${worker}" is over ${maxD1NameLength} characters`;
      throw new Error(message);
    }

    return {
      binding: getD1Binding(name),
      database_name: databaseName,
    };
  });
};
