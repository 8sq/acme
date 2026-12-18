import { fileURLToPath } from "node:url";
import type { RouteConfigEntry } from "@react-router/dev/routes";

// A real path: the SSR build fails on one through node_modules.
const getRouteFile = (relativePath: string) => {
  return fileURLToPath(new URL(relativePath, import.meta.url));
};

const acmeRoutes: RouteConfigEntry[] = [
  {
    id: "acme/health",
    path: "_health",
    file: getRouteFile("../server/routes/health.ts"),
  },
  {
    id: "acme/auth/start",
    path: "auth/:provider/start",
    file: getRouteFile("../auth/routes/start.ts"),
  },
  {
    id: "acme/auth/callback",
    path: "auth/:provider/callback",
    file: getRouteFile("../auth/routes/callback.ts"),
  },
  {
    id: "acme/auth/sign-out",
    path: "auth/sign-out",
    file: getRouteFile("../auth/routes/sign-out.ts"),
  },
  {
    id: "acme/auth/sign-in",
    path: "auth/sign-in",
    file: getRouteFile("../auth/routes/sign-in.ts"),
  },
  {
    id: "acme/auth/sign-up",
    path: "auth/sign-up",
    file: getRouteFile("../auth/routes/sign-up.ts"),
  },
  {
    id: "acme/auth/password",
    path: "auth/password",
    file: getRouteFile("../auth/routes/password.ts"),
  },
  {
    id: "acme/auth/test",
    path: "auth/:name",
    file: getRouteFile("../auth/routes/test-login.ts"),
  },
];

export const defineRoutes = (
  routes: RouteConfigEntry[],
): RouteConfigEntry[] => {
  return [...acmeRoutes, ...routes];
};
