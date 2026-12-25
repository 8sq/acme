import type { ActionFunctionArgs } from "react-router";
import {
  checkLimit,
  renderUnavailable,
} from "../../rate-limit/limiter.server.ts";
import { redirectTo, serializeSignedOut } from "../flow.server.ts";
import { checkAuthMiddleware, lookUpSession } from "../lookup.server.ts";
import { signOut } from "../sessions.server.ts";
import { clearLastLogin } from "../silent.server.ts";

export const action = async ({ request, context }: ActionFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/sign-out");
  // Never refuse to end a real session: a stolen one could then stay open.
  const session = await lookUpSession(context);
  if (session === false) return renderUnavailable();

  const refusal = session ? null : await checkLimit(context, "auth-sign-out");
  if (refusal) return refusal;

  const setCookie = await signOut(request);
  // The device cookie stays: clearing it would strip a user's own phone of its
  // own sign-in budget.
  // Still signed in at the provider: a silent check would sign them back in.
  const cookies = [setCookie, clearLastLogin(), serializeSignedOut()];
  return redirectTo("/", cookies);
};
