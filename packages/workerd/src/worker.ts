import { checkSkippedRoutes } from "@acme/shared/rate-limits";
import { createRequestHandler, type ServerBuild } from "react-router";
import { receiveRequest } from "./request.ts";
import { type StagingAuthEnv, withStagingAuth } from "./with-staging-auth.ts";

interface Env extends StagingAuthEnv {
  ASSETS: Fetcher;
}

// Every request fails while the rate limits skip a route the build lacks.
const getBuild = async () => {
  const build =
    (await import("virtual:react-router/server-build")) as ServerBuild;
  checkSkippedRoutes(__ACME_RATE_LIMITS__, build.routes);
  return build;
};
const handleRequest = createRequestHandler(getBuild, import.meta.env.MODE);

const serve = async (request: Request, env: Env) => {
  // ASSETS would use up a post's body, leaving none for the app to read.
  const canBeAsset = request.method === "GET" || request.method === "HEAD";
  if (!canBeAsset) return handleRequest(request);

  // `run_worker_first` sends assets here too, so the gate covers them.
  const asset = await env.ASSETS.fetch(request);
  return asset.status === 404 ? handleRequest(request) : asset;
};

const serveGated = withStagingAuth(serve);

export default {
  fetch: async (request: Request, env: Env) => {
    const received = receiveRequest(request);
    return received instanceof Response ? received : serveGated(received, env);
  },
} satisfies ExportedHandler<Env>;
