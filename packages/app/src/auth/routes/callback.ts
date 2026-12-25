import type { LoaderFunctionArgs } from "react-router";
import {
  clearCookie,
  clearSignedOut,
  getCallbackUrl,
  getOrigin,
  getStateCookieName,
  readLoginState,
  readReturnTo,
  redirectTo,
  renderNotFound,
  renderSignInError,
} from "../flow.server.ts";
import { checkLimit } from "../../rate-limit/limiter.server.ts";
import { checkAuthMiddleware } from "../lookup.server.ts";
import { getAuthConfig } from "../providers.server.ts";
import { signIn } from "../sessions.server.ts";
import {
  handleSilentCallback,
  isSilentCallback,
  serializeLastLogin,
} from "../silent.server.ts";
import { findOrCreateUser } from "../users.server.ts";

// Silent callbacks count apart: they must not use up the budget of clicks.
const getBudgetName = (url: URL) => {
  return isSilentCallback(url) ? "auth-oidc-silent" : "auth-oidc-callback";
};

export const loader = async ({
  request,
  context,
  params,
}: LoaderFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/<provider>/callback");
  const provider = getAuthConfig().providers.get(params.provider ?? "");
  if (!provider) return renderNotFound();

  const { name } = provider;
  const url = new URL(request.url);
  // Counted before the silent path: a forged state cookie makes it call the
  // provider.
  const refusal = await checkLimit(context, getBudgetName(url));
  const isRefused = refusal !== null;
  const silent = await handleSilentCallback(request, provider, url, isRefused);
  if (silent) return silent;
  if (refusal) return refusal;

  const cookieName = getStateCookieName(name);
  const state = readLoginState(request, cookieName);
  // Leaves the cookie to the callback it belongs to, as in a second tab.
  if (state === null || url.searchParams.get("state") !== state.state) {
    console.error(`a callback from ${name} matched no sign-in in progress`);
    return renderSignInError();
  }

  const clearState = clearCookie(cookieName);
  if (Date.now() >= state.expiresAt) {
    console.error(`a sign-in with ${name} took over 10 minutes`);
    return renderSignInError([clearState]);
  }

  const origin = getOrigin(request);
  const callbackUrl = new URL(`${getCallbackUrl(origin, name)}${url.search}`);
  try {
    const login = await provider.getLogin(callbackUrl, state);
    const user = await findOrCreateUser(login);
    const sessionCookie = await signIn(request, user.id);
    const returnTo = readReturnTo(state.returnTo, origin);
    const lastLogin = serializeLastLogin(name, user.id);
    const cookies = [clearState, sessionCookie, lastLogin, clearSignedOut()];
    return redirectTo(returnTo, cookies);
  } catch (error) {
    console.error(`a sign-in with ${name} failed:`, error);
    return renderSignInError([clearState]);
  }
};
