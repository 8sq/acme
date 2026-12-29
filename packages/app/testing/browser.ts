import { RouterContextProvider } from "react-router";
import { peerContext } from "../src/rate-limit/peer.server.ts";
import { createAuthApp } from "./sign-in.ts";

export const origin = "http://ygoma.test";

// Keeps cookies as a browser would, ignoring their attributes but Max-Age=0.
// Sends from `address`, as Workers (the header) and Node (the socket) see it.
export const createBrowser = (
  app = createAuthApp(),
  address = "198.51.100.7",
  baseUrl = origin,
) => {
  const jar = new Map<string, string>();
  const send = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", address);
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`);
    if (cookie.length > 0) headers.set("Cookie", cookie.join("; "));
    const context = new RouterContextProvider();
    context.set(peerContext, address);
    const request = new Request(new URL(url, baseUrl), { ...init, headers });
    const response = await app(request, context);
    for (const setCookie of response.headers.getSetCookie()) {
      const [pair = "", ...attributes] = setCookie.split("; ");
      const [name = "", value = ""] = pair.split("=");
      if (attributes.includes("Max-Age=0")) {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    }
    return response;
  };
  const post = (path: string, form: Record<string, string> = {}) => {
    const headers = { "Sec-Fetch-Site": "same-origin" };
    const body = new URLSearchParams(form);
    return send(path, { method: "POST", headers, body });
  };
  const getSignedInUser = async () => {
    const response = await send("/me");
    const { user } = (await response.json()) as {
      user: { name: string | null; email: string | null } | null;
    };
    return user;
  };
  return { jar, send, post, getSignedInUser };
};

export type Browser = ReturnType<typeof createBrowser>;
