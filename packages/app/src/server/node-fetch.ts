import {
  createRequestHandler,
  RouterContextProvider,
  type ServerBuild,
} from "react-router";
import { checkAppRoutes } from "../rate-limit/limiter.server.ts";
import { peerContext } from "../rate-limit/peer.server.ts";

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
  return (request: Request, client: Client) => {
    const context = new RouterContextProvider();
    context.set(peerContext, client.address);
    return handleRequest(request, context);
  };
};
