/// <reference path="./globals.d.ts" />
import { env } from "cloudflare:workers";
import {
  type AllowedHosts,
  checkHost,
  isHealthProbe,
  parseAllowedHosts,
  refuseService,
} from "@acme/shared/hosts";

type Config = { allowedHosts: AllowedHosts } | "invalid";

let config: Config | undefined;

const parseConfig = (): Config => {
  // Vite's own `server.allowedHosts` guards the dev server.
  if (__ACME_DEV_SERVER__) return { allowedHosts: null };

  const { ALLOWED_HOSTS: value } = env as Record<string, unknown>;
  try {
    return { allowedHosts: parseAllowedHosts(value) };
  } catch (error) {
    console.error("every request but /_health answers 503:", error);
    return "invalid";
  }
};

const getConfig = () => {
  config ??= parseConfig();
  return config;
};

export const receiveRequest = (request: Request, _peer?: string) => {
  const current = getConfig();
  const url = new URL(request.url);
  if (current === "invalid") {
    return isHealthProbe(request.method, url) ? request : refuseService();
  }

  return checkHost(current.allowedHosts, request.method, url) ?? request;
};

export const checkAllowedHosts = () => {
  if (getConfig() === "invalid") {
    throw new Error("ALLOWED_HOSTS is invalid: see the logs");
  }
};
