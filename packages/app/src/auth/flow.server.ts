import { runtime } from "#runtime";
import type { LoginChecks } from "./oidc.server.ts";
import {
  createToken,
  readCookieValues,
  serializeCookie,
} from "./sessions.server.ts";

const stateSeconds = 10 * 60;
const maxReturnToLength = 2000;

interface LoginState extends LoginChecks {
  returnTo: string;
  expiresAt: number;
}

const privateHeaders = { "Cache-Control": "no-store" };

// Node behind a proxy sees http in `request.url`; Workers see the public URL.
export const getOrigin = (request: Request) => {
  return runtime.publicOrigin ?? new URL(request.url).origin;
};

const pathPattern = /^\/(?![/\\])/u;

// Anything but a path on this origin is `/`: `//x` and `/\x` leave it.
export const readReturnTo = (value: unknown, origin: string) => {
  if (typeof value !== "string" || !pathPattern.test(value)) return "/";

  const url = URL.parse(value, origin);
  if (url?.origin !== origin) return "/";

  // Checked again: `/.//x` parses to the path `//x`.
  const returnTo = `${url.pathname}${url.search}${url.hash}`;
  const isPath = pathPattern.test(returnTo);
  return isPath && returnTo.length <= maxReturnToLength ? returnTo : "/";
};

// Never the request path: React Router also matches `/Auth/x/callback/`.
export const getCallbackUrl = (origin: string, provider: string) => {
  return `${origin}/auth/${provider}/callback`;
};

// Our forms only: multipart bodies are never parsed.
export const readForm = async (request: Request) => {
  const type = request.headers.get("Content-Type") ?? "";
  const isUrlEncoded = /^application\/x-www-form-urlencoded\b/iu.test(type);
  return new URLSearchParams(isUrlEncoded ? await request.text() : "");
};

export const escapeHtml = (text: string) => {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
};

export const renderPage = (title: string, body: string, status = 200) => {
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body>${body}</body>
</html>`;
  const headers = {
    ...privateHeaders,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    // Links must not leak the callback URL, with its code and state.
    "Referrer-Policy": "no-referrer",
  };
  return new Response(html, { status, headers });
};

// One page whatever failed: the logs say why, the browser never does.
export const renderSignInError = (setCookies: string[] = []) => {
  const body =
    '<h1>Sign-in failed</h1><p>Something went wrong while signing you in.</p><p><a href="/">Back to the home page</a></p>';
  const response = renderPage("Sign-in failed", body, 400);
  for (const cookie of setCookies) {
    response.headers.append("Set-Cookie", cookie);
  }
  return response;
};

export const renderNotFound = () => {
  return new Response("Not found", { status: 404, headers: privateHeaders });
};

// 303: the browser follows a form post with a GET.
export const redirectTo = (location: string, setCookies: string[]) => {
  const headers = new Headers({ ...privateHeaders, Location: location });
  for (const cookie of setCookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
};

export const createLoginChecks = (): LoginChecks => {
  return {
    state: createToken(),
    nonce: createToken(),
    codeVerifier: createToken(),
  };
};

const getStateCookieName = (provider: string) => `auth-${provider}`;

const encodeBase64Url = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  const base64 = btoa(String.fromCodePoint(...bytes));
  return base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const decodeBase64Url = (value: string) => {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(base64), (char) => {
    return char.codePointAt(0) ?? 0;
  });
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
};

export const serializeLoginState = (
  provider: string,
  checks: LoginChecks,
  returnTo: string,
) => {
  const expiresAt = Date.now() + stateSeconds * 1000;
  const state: LoginState = { ...checks, returnTo, expiresAt };
  const value = encodeBase64Url(JSON.stringify(state));
  return serializeCookie(getStateCookieName(provider), value, stateSeconds);
};

export const clearLoginState = (provider: string) => {
  return serializeCookie(getStateCookieName(provider), "", 0);
};

const isFilled = (value: unknown): value is string => {
  return typeof value === "string" && value !== "";
};

// Null unless the request carries exactly one cookie, with every field set.
export const readLoginState = (
  request: Request,
  provider: string,
): LoginState | null => {
  const values = readCookieValues(request, getStateCookieName(provider));
  const [value] = values;
  if (value === undefined || values.length > 1) return null;

  try {
    const state: unknown = JSON.parse(decodeBase64Url(value));
    if (typeof state !== "object" || state === null) return null;

    const {
      state: id,
      nonce,
      codeVerifier,
      returnTo,
      expiresAt,
    } = state as Record<string, unknown>;
    const isComplete =
      isFilled(id) &&
      isFilled(nonce) &&
      isFilled(codeVerifier) &&
      isFilled(returnTo) &&
      typeof expiresAt === "number";
    if (!isComplete) return null;

    return { state: id, nonce, codeVerifier, returnTo, expiresAt };
  } catch {
    return null;
  }
};
