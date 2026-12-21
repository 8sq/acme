import { createContext } from "react-router";

// The socket's address on Node, empty for a Unix socket; Workers need none.
export const peerContext = createContext<string | null>(null);
