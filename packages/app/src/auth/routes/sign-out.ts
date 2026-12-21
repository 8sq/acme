import type { ActionFunctionArgs } from "react-router";
import { redirectTo, serializeSignedOut } from "../flow.server.ts";
import { checkAuthMiddleware } from "../lookup.server.ts";
import { signOut } from "../sessions.server.ts";
import { clearLastLogin } from "../silent.server.ts";

export const action = async ({ request, context }: ActionFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/sign-out");
  const setCookie = await signOut(request);
  // The device cookie stays: clearing it would strip a user's own phone of its
  // own sign-in budget.
  // Still signed in at the provider: a silent check would sign them back in.
  const cookies = [setCookie, clearLastLogin(), serializeSignedOut()];
  return redirectTo("/", cookies);
};
