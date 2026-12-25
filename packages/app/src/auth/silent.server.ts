import {
  clearCookie,
  createLoginChecks,
  getCallbackUrl,
  getOrigin,
  readLoginState,
  readReturnTo,
  redirectTo,
  serializeLoginState,
} from "./flow.server.ts";
import type { AuthProvider } from "./oidc.server.ts";
import { getAuthConfig } from "./providers.server.ts";
import {
  countCookies,
  findSession,
  readCookieValues,
  type Session,
  serializeCookie,
  signIn,
} from "./sessions.server.ts";
import { findUserId, type Login } from "./users.server.ts";

// `_` keeps these apart from `auth-<provider>`: provider names have none.
const lastLoginCookie = "auth_last";
const cooldownCookie = "auth_silent";
const lastLoginSeconds = 400 * 24 * 60 * 60;
const cooldownSeconds = 10 * 60;
// Silent states start with it; click states are base64url, with no `.`.
const silentPrefix = "s.";
const tokenPattern = /^[\w-]{43}$/u;
// Each attempt's cookie holds the path: together they must fit in a header.
const maxAttempts = 3;
const maxPathLength = 500;
const skippedPaths = /^\/(?:auth\/|_health\/?$)/iu;
// What a provider answers when it would need to show a screen.
const quietErrors = new Set([
  "login_required",
  "consent_required",
  "interaction_required",
  "account_selection_required",
]);

const getSilentCookieName = (provider: string, token: string) => {
  return `auth-${provider}.${token}`;
};

export const serializeLastLogin = (provider: string, userId: string) => {
  const value = `${provider}.${userId}`;
  return serializeCookie(lastLoginCookie, value, lastLoginSeconds);
};

export const clearLastLogin = () => clearCookie(lastLoginCookie);

const readLastLogin = (request: Request) => {
  const values = readCookieValues(request, lastLoginCookie);
  const [value] = values;
  if (value === undefined || values.length > 1) return null;

  const [provider = "", userId = "", ...rest] = value.split(".");
  if (provider === "" || userId === "" || rest.length > 0) return null;

  return { provider, userId };
};

const loggedErrors = new WeakSet<object>();

// The provider's failure is remembered for 10 s: log it once, not per page.
const logStartError = (name: string, error: unknown) => {
  if (typeof error === "object" && error !== null) {
    if (loggedErrors.has(error)) return;

    loggedErrors.add(error);
  }
  console.error(`a silent sign-in with ${name} could not start:`, error);
};

// A failed lookup counts as a session: never sign in over an unknown state.
const hasLiveSession = async (
  request: Request,
  findSessionOnce: () => Promise<Session | null>,
) => {
  if (readCookieValues(request, "session").length === 0) return false;

  const session = await findSessionOnce().catch(() => undefined);
  return session !== null;
};

// Prefetches, fetches, iframes and browsers without Sec-Fetch-* never qualify.
const isPageNavigation = ({ method, headers }: Request) => {
  return (
    method === "GET" &&
    headers.get("Sec-Fetch-Mode") === "navigate" &&
    headers.get("Sec-Fetch-Dest") === "document" &&
    !headers.has("Sec-Purpose") &&
    !headers.has("Purpose")
  );
};

// A session cookie skips it, live or not: no query on every page. Expired
// sessions lose their cookie with them, after 30 days.
const findSilentProvider = (request: Request) => {
  const url = new URL(request.url);
  const isSkipped =
    !isPageNavigation(request) ||
    skippedPaths.test(url.pathname) ||
    readCookieValues(request, "session").length > 0 ||
    readCookieValues(request, cooldownCookie).length > 0;
  if (isSkipped) return null;

  const lastLogin = readLastLogin(request);
  if (lastLogin === null) return null;

  const provider = getAuthConfig().providers.get(lastLogin.provider);
  const attempts = countCookies(request, `auth-${lastLogin.provider}.`);
  return provider && attempts < maxAttempts ? provider : null;
};

/**
 * A redirect to the provider with `prompt=none`, for a returning user.
 */
export const getSilentRedirect = async (request: Request) => {
  const provider = findSilentProvider(request);
  if (!provider) return null;

  const url = new URL(request.url);
  const origin = getOrigin(request);
  const path = `${url.pathname}${url.search}`;
  // A path the sanitiser would change sends nobody elsewhere: skip instead.
  const isSafePath = readReturnTo(path, origin) === path;
  if (!isSafePath || path.length > maxPathLength) return null;

  const { name } = provider;
  const checks = createLoginChecks();
  const token = checks.state;
  const silentChecks = { ...checks, state: `${silentPrefix}${token}` };
  const redirectUri = getCallbackUrl(origin, name);
  try {
    const authorizationUrl = await provider.getAuthorizationUrl({
      ...silentChecks,
      redirectUri,
      prompt: "none",
    });
    const cookieName = getSilentCookieName(name, token);
    // The cooldown caps attempts whatever happens to this one.
    return redirectTo(authorizationUrl.href, [
      serializeLoginState(cookieName, silentChecks, path, true),
      serializeCookie(cooldownCookie, "1", cooldownSeconds),
    ]);
  } catch (error) {
    logStartError(name, error);
    return null;
  }
};

type SilentChecks = Parameters<AuthProvider["getLogin"]>[1];

// Our own failure, after the provider said yes, keeps auth_last: `[]`.
const signInSilently = async (
  login: Login,
  request: Request,
  { provider, userId }: { provider: string; userId: string },
) => {
  try {
    // A shared browser: never another person's account, nor a new one.
    if ((await findUserId(login)) !== userId) return null;

    // Two tabs finishing at once each make a session; the loser's row expires.
    const sessionCookie = await signIn(request, userId);
    return [sessionCookie, serializeLastLogin(provider, userId)];
  } catch (error) {
    console.error(`signing in silently with ${provider} failed:`, error);
    return [];
  }
};

// Null when the provider's user is not the one who signed in here before.
const finishSilentSignIn = async (
  request: Request,
  provider: AuthProvider,
  callbackUrl: URL,
  checks: SilentChecks,
) => {
  const lastLogin = readLastLogin(request);
  const isSignedIn = await hasLiveSession(request, async () => {
    return findSession(request);
  });
  // Signed out, or signed in by a click, while the check ran.
  if (lastLogin?.provider !== provider.name || isSignedIn) return [];

  const login = await provider.getLogin(callbackUrl, checks);
  return signInSilently(login, request, lastLogin);
};

export const isSilentCallback = (url: URL) => {
  return url.searchParams.get("state")?.startsWith(silentPrefix) ?? false;
};

/**
 * The response to a silent attempt's callback, or null for a click's.
 *
 * Never shows the error page: the user only opened a page.
 */
export const handleSilentCallback = async (
  request: Request,
  provider: AuthProvider,
  url: URL,
  isRefused: boolean,
) => {
  if (!isSilentCallback(url)) return null;

  const state = url.searchParams.get("state") ?? "";
  const token = state.slice(silentPrefix.length);
  if (!tokenPattern.test(token)) return redirectTo("/", []);

  const { name } = provider;
  const cookieName = getSilentCookieName(name, token);
  const checks = readLoginState(request, cookieName);
  if (!checks?.isSilent || checks.state !== state) return redirectTo("/", []);

  const origin = getOrigin(request);
  const returnTo = readReturnTo(checks.returnTo, origin);
  const clearState = clearCookie(cookieName);
  const giveUp = () => redirectTo(returnTo, [clearState, clearLastLogin()]);
  // Too slow, as after a suspend, or over the rate limit: the provider never
  // said no, so auth_last stays.
  if (isRefused || Date.now() >= checks.expiresAt) {
    return redirectTo(returnTo, [clearState]);
  }

  const providerError = url.searchParams.get("error");
  if (providerError !== null) {
    if (!quietErrors.has(providerError)) {
      console.error(`a silent sign-in with ${name} failed: ${providerError}`);
    }
    return giveUp();
  }

  const callbackUrl = new URL(`${getCallbackUrl(origin, name)}${url.search}`);
  try {
    const cookies = await finishSilentSignIn(
      request,
      provider,
      callbackUrl,
      checks,
    );
    return cookies ? redirectTo(returnTo, [clearState, ...cookies]) : giveUp();
  } catch (error) {
    console.error(`a silent sign-in with ${name} failed:`, error);
    return giveUp();
  }
};
