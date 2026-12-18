import type { webcrypto } from "node:crypto";
import {
  createRequestHandler,
  type LoaderFunctionArgs,
  type ServerBuild,
} from "react-router";
import { authMiddleware, getUser } from "../src/auth/index.server.ts";
import * as callbackRoute from "../src/auth/routes/callback.ts";
import * as passwordRoute from "../src/auth/routes/password.ts";
import * as signInRoute from "../src/auth/routes/sign-in.ts";
import * as signOutRoute from "../src/auth/routes/sign-out.ts";
import * as signUpRoute from "../src/auth/routes/sign-up.ts";
import * as startRoute from "../src/auth/routes/start.ts";
import * as testLoginRoute from "../src/auth/routes/test-login.ts";

interface IdTokenChanges {
  claims?: Record<string, unknown>;
  isSignedByOtherKey?: boolean;
}

interface Grant {
  redirectUri: string;
  nonce: string;
  challenge: string;
  claims: Record<string, unknown>;
  changes: IdTokenChanges;
}

type KeyPair = webcrypto.CryptoKeyPair;

interface TestIssuerOptions {
  issuer?: string;
  authMethods?: string[];
}

const algorithm = {
  name: "RSASSA-PKCS1-v1_5",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: "SHA-256",
};
const kid = "key-1";

const encodeBase64Url = (bytes: Uint8Array) => {
  const base64 = btoa(String.fromCodePoint(...bytes));
  return base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const encodeJson = (value: unknown) => {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
};

const getChallenge = async (verifier: string) => {
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return encodeBase64Url(new Uint8Array(digest));
};

const generateKeys = async (): Promise<KeyPair> => {
  const usages: webcrypto.KeyUsage[] = ["sign", "verify"];
  return crypto.subtle.generateKey(algorithm, true, usages);
};

// RFC 6749 form-encodes the id and secret before the base64.
const readBasicAuth = (request: Request) => {
  const header = request.headers.get("Authorization") ?? "";
  const credentials = atob(header.replace(/^Basic /u, "")).split(":");
  return credentials.map((part) => decodeURIComponent(part));
};

const getCallbackUrl = (
  authorizationUrl: string,
  params: Record<string, string>,
) => {
  const { searchParams } = new URL(authorizationUrl);
  const callback = new URL(searchParams.get("redirect_uri") ?? "");
  const state = searchParams.get("state") ?? "";
  for (const [name, value] of Object.entries({ ...params, state })) {
    callback.searchParams.set(name, value);
  }
  return callback.href;
};

const readUser = async ({ context }: LoaderFunctionArgs) => {
  return Response.json({ user: await getUser(context) });
};

const createRoute = (id: string, path: string, module: object) => {
  return { id, path, parentId: "root", module };
};

// The auth routes, and the signed-in user at /me.
export const createAuthApp = (hasMiddleware = true) => {
  const build = {
    entry: {
      module: {
        default: () => new Response("page"),
        handleError: () => undefined,
      },
    },
    routes: {
      root: {
        id: "root",
        path: "",
        module: {
          default: () => null,
          middleware: hasMiddleware ? [authMiddleware] : [],
        },
      },
      me: createRoute("me", "me", { loader: readUser }),
      start: createRoute("start", "auth/:provider/start", startRoute),
      callback: createRoute(
        "callback",
        "auth/:provider/callback",
        callbackRoute,
      ),
      signOut: createRoute("signOut", "auth/sign-out", signOutRoute),
      signIn: createRoute("signIn", "auth/sign-in", signInRoute),
      signUp: createRoute("signUp", "auth/sign-up", signUpRoute),
      password: createRoute("password", "auth/password", passwordRoute),
      testLogin: createRoute("testLogin", "auth/:name", testLoginRoute),
    },
    assets: { routes: {}, entry: { imports: [], module: "" }, version: "1" },
    basename: "/",
    future: {},
    ssr: true,
    prerender: [],
    routeDiscovery: { mode: "initial", manifestPath: "/__manifest" },
  };
  return createRequestHandler(build as unknown as ServerBuild, "test");
};

interface Issuer {
  issuer: string;
  clientId: string;
  clientSecret: string;
  authMethods: string[];
  usedAuthMethods: string[];
  grants: Map<string, Grant>;
  keys: KeyPair;
  otherKeys: KeyPair;
  publicJwk: webcrypto.JsonWebKey;
}

const getMetadata = ({ issuer, authMethods }: Issuer) => {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: authMethods,
  };
};

const isClient = (issuer: Issuer, request: Request, body: URLSearchParams) => {
  const method = request.headers.has("Authorization")
    ? "client_secret_basic"
    : "client_secret_post";
  issuer.usedAuthMethods.push(method);
  const [id, secret] =
    method === "client_secret_basic"
      ? readBasicAuth(request)
      : [body.get("client_id"), body.get("client_secret")];
  const isAllowed = issuer.authMethods.includes(method);
  return isAllowed && id === issuer.clientId && secret === issuer.clientSecret;
};

const signIdToken = async (issuer: Issuer, grant: Grant) => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: issuer.issuer,
    aud: issuer.clientId,
    iat: now,
    exp: now + 300,
    nonce: grant.nonce,
    ...grant.claims,
    ...grant.changes.claims,
  };
  const input = `${encodeJson({ alg: "RS256", kid })}.${encodeJson(payload)}`;
  const { privateKey } = grant.changes.isSignedByOtherKey
    ? issuer.otherKeys
    : issuer.keys;
  const data = new TextEncoder().encode(input);
  const signature = await crypto.subtle.sign(algorithm.name, privateKey, data);
  return `${input}.${encodeBase64Url(new Uint8Array(signature))}`;
};

const answerToken = async (issuer: Issuer, request: Request) => {
  const body = new URLSearchParams(await request.text());
  const code = body.get("code") ?? "";
  const grant = issuer.grants.get(code);
  issuer.grants.delete(code);
  const challenge = await getChallenge(body.get("code_verifier") ?? "");
  const isValid =
    grant !== undefined &&
    isClient(issuer, request, body) &&
    body.get("redirect_uri") === grant.redirectUri &&
    challenge === grant.challenge;
  if (!isValid) {
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }

  return Response.json({
    access_token: "access",
    token_type: "Bearer",
    expires_in: 300,
    id_token: await signIdToken(issuer, grant),
  });
};

const createHandler = (issuer: Issuer, requestedPaths: string[]) => {
  return async (request: Request) => {
    const { pathname } = new URL(request.url);
    requestedPaths.push(pathname);
    if (pathname === "/.well-known/openid-configuration") {
      return Response.json(getMetadata(issuer));
    }
    if (pathname === "/jwks") {
      const key = { ...issuer.publicJwk, kid, alg: "RS256", use: "sig" };
      return Response.json({ keys: [key] });
    }
    if (pathname === "/token" && request.method === "POST") {
      return answerToken(issuer, request);
    }
    return new Response("Not found", { status: 404 });
  };
};

// Where the provider sends the browser once the user agrees.
const createAuthorize = ({ grants }: Issuer) => {
  return (
    authorizationUrl: string,
    claims: Record<string, unknown>,
    changes: IdTokenChanges = {},
  ) => {
    const { searchParams } = new URL(authorizationUrl);
    const code = crypto.randomUUID();
    grants.set(code, {
      redirectUri: searchParams.get("redirect_uri") ?? "",
      nonce: searchParams.get("nonce") ?? "",
      challenge: searchParams.get("code_challenge") ?? "",
      claims,
      changes,
    });
    return getCallbackUrl(authorizationUrl, { code });
  };
};

const deny = (authorizationUrl: string, error = "access_denied") => {
  return getCallbackUrl(authorizationUrl, { error });
};

/**
 * An OpenID provider in memory, reached through a stubbed `fetch`.
 */
export const createTestIssuer = async ({
  issuer: url = "https://idp.test",
  authMethods = ["client_secret_basic"],
}: TestIssuerOptions = {}) => {
  const [keys, otherKeys] = await Promise.all([generateKeys(), generateKeys()]);
  const issuer: Issuer = {
    issuer: url,
    clientId: "ygoma-client",
    clientSecret: "ygoma-secret",
    authMethods,
    usedAuthMethods: [],
    grants: new Map(),
    keys,
    otherKeys,
    publicJwk: await crypto.subtle.exportKey("jwk", keys.publicKey),
  };
  const requestedPaths: string[] = [];
  return {
    issuer: url,
    clientId: issuer.clientId,
    clientSecret: issuer.clientSecret,
    requestedPaths,
    usedAuthMethods: issuer.usedAuthMethods,
    handle: createHandler(issuer, requestedPaths),
    authorize: createAuthorize(issuer),
    deny,
  };
};

export type TestIssuer = Awaited<ReturnType<typeof createTestIssuer>>;
