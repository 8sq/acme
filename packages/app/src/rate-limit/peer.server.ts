import { createContext } from "react-router";

// Set on Node only: the socket's address, empty once the connection closed.
export const peerContext = createContext<string | null>(null);
