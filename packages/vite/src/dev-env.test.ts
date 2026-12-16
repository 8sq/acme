import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConfigEnv, UserConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEnvFilesPlugin } from "./ssr.ts";
import { skipUnderVitest } from "./vitest.ts";

type ConfigHook = (config: UserConfig, env: ConfigEnv) => void;
type ApplyHook = (config: UserConfig, env: ConfigEnv) => boolean;

const names = ["ACME_ENV_A", "ACME_ENV_B", "ACME_ENV_C", "ACME_ENV_D"];
const serve: ConfigEnv = { command: "serve", mode: "development" };
let basePath = "";
let root = "";

const runConfig = (config: UserConfig) => {
  const hook = createEnvFilesPlugin().config as ConfigHook;
  hook(config, serve);
};

describe("the env files plugin", () => {
  beforeEach(() => {
    basePath = mkdtempSync(path.join(tmpdir(), "acme-env-"));
    root = path.join(basePath, "app");
    mkdirSync(root);
    writeFileSync(path.join(root, ".env"), "ACME_ENV_A=env\nACME_ENV_B=env");
    writeFileSync(path.join(root, ".env.local"), "ACME_ENV_B=local");
    writeFileSync(path.join(root, ".env.development.local"), "ACME_ENV_C=mode");
  });

  afterEach(() => {
    rmSync(basePath, { recursive: true });
    for (const name of names) Reflect.deleteProperty(process.env, name);
  });

  it("gives the dev server every variable, later files winning", () => {
    runConfig({ root });

    expect(names.map((name) => process.env[name])).toEqual([
      "env",
      "local",
      "mode",
      undefined,
    ]);
  });

  it("leaves a variable the shell set", () => {
    process.env.ACME_ENV_B = "shell";
    runConfig({ root });

    expect(process.env.ACME_ENV_B).toBe("shell");
  });

  it("reads the envDir, or nothing when it is false", () => {
    writeFileSync(path.join(basePath, ".env.local"), "ACME_ENV_D=dir");
    runConfig({ root, envDir: false });
    expect(process.env.ACME_ENV_A).toBeUndefined();

    runConfig({ root, envDir: ".." });
    expect(process.env.ACME_ENV_D).toBe("dir");
  });

  it("is off in builds and under Vitest", () => {
    const plugin = skipUnderVitest(createEnvFilesPlugin());
    const apply = plugin.apply as ApplyHook;
    const vitestConfig = { plugins: [{ name: "vitest:config" }] };

    expect(apply({}, { ...serve, command: "build" })).toBe(false);
    expect(apply(vitestConfig, serve)).toBe(false);
    expect(apply({}, serve)).toBe(true);
  });
});
