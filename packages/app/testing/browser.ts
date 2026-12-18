import { createAuthApp } from "./sign-in.ts";

export const origin = "http://ygoma.test";

// Keeps cookies as a browser would, ignoring their attributes but Max-Age=0.
export const createBrowser = (app = createAuthApp()) => {
  const jar = new Map<string, string>();
  const send = async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`);
    if (cookie.length > 0) headers.set("Cookie", cookie.join("; "));
    const response = await app(
      new Request(new URL(url, origin), { ...init, headers }),
    );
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
