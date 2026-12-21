import type { ActionFunctionArgs } from "react-router";
import {
  createLoginChecks,
  getCallbackUrl,
  getOrigin,
  getStateCookieName,
  hasSignedOut,
  readForm,
  readReturnTo,
  redirectTo,
  renderNotFound,
  renderSignInError,
  renderTooLarge,
  serializeLoginState,
} from "../flow.server.ts";
import { checkLimit } from "../../rate-limit/limiter.server.ts";
import { checkAuthMiddleware } from "../lookup.server.ts";
import { getAuthConfig } from "../providers.server.ts";

export const action = async ({
  request,
  context,
  params,
}: ActionFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/<provider>/start");
  const provider = getAuthConfig().providers.get(params.provider ?? "");
  if (!provider) return renderNotFound();

  const refusal = await checkLimit(context, "auth-oidc-start");
  if (refusal) return refusal;

  const origin = getOrigin(request);
  const form = await readForm(request);
  if (form === null) return renderTooLarge();

  const returnTo = readReturnTo(form.get("returnTo"), origin);
  const checks = createLoginChecks();
  const redirectUri = getCallbackUrl(origin, provider.name);
  try {
    // After a sign-out, the next sign-in may well be someone else.
    const prompt = hasSignedOut(request) ? "select_account" : undefined;
    const url = await provider.getAuthorizationUrl({
      ...checks,
      redirectUri,
      prompt,
    });
    const cookieName = getStateCookieName(provider.name);
    const cookie = serializeLoginState(cookieName, checks, returnTo);
    return redirectTo(url.href, [cookie]);
  } catch (error) {
    console.error(`starting a sign-in with ${provider.name} failed:`, error);
    return renderSignInError();
  }
};
