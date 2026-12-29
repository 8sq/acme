import {
  createRequestHandler,
  RouterContextProvider,
  type ServerBuild,
} from "react-router";
import { checkAllowedHosts, receiveRequest } from "#runtime/request";
import { checkAppRoutes } from "../rate-limit/limiter.server.ts";
import { peerContext } from "../rate-limit/peer.server.ts";
import { addHealthCheck } from "./health.ts";

// Runs on import, so `/_health?full` checks the hosts on Workers too.
addHealthCheck("hosts", checkAllowedHosts);

interface Client {
  address: string;
}

/**
 * A `fetch` for the build: react-router-serve passes it the client's socket.
 *
 * Throws when the rate limits skip a route the build lacks.
 */
export const createNodeFetch = (build: ServerBuild) => {
  checkAppRoutes(build);
  const handleRequest = createRequestHandler(build, process.env.NODE_ENV);
  // Two parameters: node-fetch-server passes the client only to such a handler.
  return async (request: Request, client: Client) => {
    const received = receiveRequest(request, client.address);
    if (received instanceof Response) return received;

    const context = new RouterContextProvider();
    context.set(peerContext, client.address);
    return handleRequest(received, context);
  };
};
