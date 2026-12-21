import {
  createRequestHandler,
  RouterContextProvider,
  type ServerBuild,
} from "react-router";
import { peerContext } from "../rate-limit/peer.server.ts";

interface Client {
  address: string;
}

/**
 * A `fetch` for the build: react-router-serve passes it the client's socket.
 */
export const createNodeFetch = (build: ServerBuild) => {
  const handleRequest = createRequestHandler(build, process.env.NODE_ENV);
  // Two parameters: node-fetch-server passes the client only to such a handler.
  return (request: Request, client: Client) => {
    const context = new RouterContextProvider();
    context.set(peerContext, client.address);
    return handleRequest(request, context);
  };
};
