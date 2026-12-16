import type { ActionFunctionArgs } from "react-router";
import {
  createLoginChecks,
  getCallbackUrl,
  getOrigin,
  readForm,
  readReturnTo,
  redirectTo,
  renderNotFound,
  renderSignInError,
  serializeLoginState,
} from "../flow.server.ts";
import { checkAuthMiddleware } from "../middleware.server.ts";
import { getAuthConfig } from "../providers.server.ts";

export const action = async ({
  request,
  context,
  params,
}: ActionFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/<provider>/start");
  const provider = getAuthConfig().providers.get(params.provider ?? "");
  if (!provider) return renderNotFound();

  const origin = getOrigin(request);
  const form = await readForm(request);
  const returnTo = readReturnTo(form.get("returnTo"), origin);
  const checks = createLoginChecks();
  const redirectUri = getCallbackUrl(origin, provider.name);
  try {
    const url = await provider.getAuthorizationUrl({ ...checks, redirectUri });
    const cookie = serializeLoginState(provider.name, checks, returnTo);
    return redirectTo(url.href, [cookie]);
  } catch (error) {
    console.error(`starting a sign-in with ${provider.name} failed:`, error);
    return renderSignInError();
  }
};
