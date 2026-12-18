import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  escapeHtml,
  getOrigin,
  readForm,
  readReturnTo,
  redirectTo,
  renderNotFound,
  renderPage,
  renderTooLarge,
} from "../flow.server.ts";
import { checkAuthMiddleware } from "../middleware.server.ts";
import { hasTestLogin } from "../providers.server.ts";
import { signIn } from "../sessions.server.ts";
import { findOrCreateUser } from "../users.server.ts";

const maxNameLength = 64;

// Exact: React Router matches paths ignoring case.
const isTestLogin = (params: LoaderFunctionArgs["params"]) => {
  return params.name === "test" && hasTestLogin();
};

const renderForm = (returnTo: string, status = 200) => {
  const error = status === 200 ? "" : "<p>Enter a name.</p>";
  const body = `<h1>Test login</h1>${error}
<form method="post">
<input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">
<label>Name <input name="name" required maxlength="${maxNameLength}" autofocus></label>
<button>Sign in</button>
</form>`;
  return renderPage("Test login", body, status);
};

export const loader = ({ request, context, params }: LoaderFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/test");
  if (!isTestLogin(params)) return renderNotFound();

  const value = new URL(request.url).searchParams.get("returnTo");
  return renderForm(readReturnTo(value, getOrigin(request)));
};

export const action = async ({
  request,
  context,
  params,
}: ActionFunctionArgs) => {
  checkAuthMiddleware(context, "/auth/test");
  if (!isTestLogin(params)) return renderNotFound();

  const form = await readForm(request);
  if (form === null) return renderTooLarge();

  const returnTo = readReturnTo(form.get("returnTo"), getOrigin(request));
  const value = form.get("name");
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "" || name.length > maxNameLength) {
    return renderForm(returnTo, 400);
  }

  const user = await findOrCreateUser({
    provider: "test",
    subject: name,
    name,
  });
  const sessionCookie = await signIn(request, user.id);
  return redirectTo(returnTo, [sessionCookie]);
};
