import type { ActionFunctionArgs } from "react-router";
import { redirectTo } from "../flow.server.ts";
import { checkAuthMiddleware } from "../middleware.server.ts";
import { signOut } from "../sessions.server.ts";

export const action = async ({ request, context }: ActionFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/sign-out");
  const setCookie = await signOut(request);
  return redirectTo("/", [setCookie]);
};
