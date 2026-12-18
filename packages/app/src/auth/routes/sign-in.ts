import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  escapeHtml,
  getOrigin,
  readReturnTo,
  redirectTo,
  renderNotFound,
  renderTooLarge,
} from "../flow.server.ts";
import {
  findPasswordAccount,
  signInWithPassword,
} from "../password-accounts.server.ts";
import type { PasswordConfig } from "../password-config.server.ts";
import { hashPassword, verifyPassword } from "../password-hash.server.ts";
import {
  findPasswordConfig,
  readFields,
  renderBusy,
  renderForm,
} from "../password-pages.server.ts";
import { normalizeIdentifier } from "../password-rules.server.ts";
import { clearLastLogin } from "../silent.server.ts";

const path = "/auth/sign-in";

const render = (
  config: PasswordConfig,
  returnTo: string,
  identifier = "",
  status = 200,
) => {
  const signUpUrl = `/auth/sign-up?returnTo=${encodeURIComponent(returnTo)}`;
  const footer = config.canSignUp
    ? `<p><a href="${escapeHtml(signUpUrl)}">Create an account</a></p>`
    : "";
  const errors = status === 400 ? ["Wrong username, email or password."] : [];
  const fields = [
    {
      name: "identifier",
      label: "Username or email",
      autocomplete: "username",
      value: identifier,
    },
    {
      name: "password",
      label: "Password",
      type: "password" as const,
      autocomplete: "current-password",
    },
  ];
  const title = "Sign in";
  const button = title;
  return renderForm({
    title,
    fields,
    button,
    returnTo,
    errors,
    footer,
    status,
  });
};

export const loader = ({ request, context }: LoaderFunctionArgs) => {
  const config = findPasswordConfig(request, context, path);
  if (!config) return renderNotFound();

  const value = new URL(request.url).searchParams.get("returnTo");
  return render(config, readReturnTo(value, getOrigin(request)));
};

// Wrong password, unknown user and refused hash look and cost the same.
export const action = async ({ request, context }: ActionFunctionArgs) => {
  const config = findPasswordConfig(request, context, path);
  if (!config) return renderNotFound();

  const fields = await readFields(request, [
    "identifier",
    "password",
    "returnTo",
  ]);
  if (fields === null) return renderTooLarge();

  const { identifier, password } = fields;
  const returnTo = readReturnTo(fields.returnTo, getOrigin(request));
  const normalized = normalizeIdentifier(identifier);
  const account = normalized && (await findPasswordAccount(normalized));
  const stored = account ? account.passwordHash : null;
  const verification = await verifyPassword(password, stored, config);
  if (verification.result === "busy") return renderBusy();

  // A busy rehash is skipped: the next sign-in tries again.
  const isMatch = account && verification.result === "match";
  const newHash =
    isMatch && verification.needsRehash
      ? await hashPassword(password, config)
      : null;
  const cookie = isMatch
    ? await signInWithPassword(request, account, newHash)
    : null;
  if (cookie === null) return render(config, returnTo, identifier, 400);

  // Without the clear, a silent OIDC sign-in would swap in the last OIDC user.
  return redirectTo(returnTo, [cookie, clearLastLogin()]);
};
