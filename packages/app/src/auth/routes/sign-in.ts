import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { checkLimit } from "../../rate-limit/limiter.server.ts";
import {
  findKnownDevice,
  getIdentifierKey,
  redirectSignedIn,
} from "../devices.server.ts";
import {
  escapeHtml,
  getOrigin,
  readReturnTo,
  renderNotFound,
  renderTooLarge,
} from "../flow.server.ts";
import {
  findPasswordAccount,
  type PasswordAccount,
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

// A known device has its own budget, so guessing cannot lock its owner out.
// Accepted: its holder can test whether an email belongs to that same account.
const checkAccountLimit = async (
  { request, context }: ActionFunctionArgs,
  config: PasswordConfig,
  { identifier, normalized }: { identifier: string; normalized: string | null },
  account: PasswordAccount | null,
) => {
  const device = findKnownDevice(request, account, config);
  if (device !== null) {
    return checkLimit(context, "auth-password-device", device);
  }

  const key = getIdentifierKey(config, identifier, normalized);
  return checkLimit(context, "auth-password-identifier", key);
};

// Wrong password, unknown user and refused hash look and cost the same.
// The address budget comes first, before the body, any query or hash.
export const action = async (args: ActionFunctionArgs) => {
  const { request, context } = args;
  const config = findPasswordConfig(request, context, path);
  if (!config) return renderNotFound();

  const addressRefusal = await checkLimit(context, "auth-password-address");
  if (addressRefusal) return addressRefusal;

  const fields = await readFields(request, [
    "identifier",
    "password",
    "returnTo",
  ]);
  if (fields === null) return renderTooLarge();

  const { identifier, password } = fields;
  const returnTo = readReturnTo(fields.returnTo, getOrigin(request));
  const normalized = normalizeIdentifier(identifier);
  const account = normalized ? await findPasswordAccount(normalized) : null;
  const typed = { identifier, normalized };
  const refusal = await checkAccountLimit(args, config, typed, account);
  if (refusal) return refusal;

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
  if (!account || cookie === null) {
    return render(config, returnTo, identifier, 400);
  }

  const { userId, generation } = account;
  return redirectSignedIn(returnTo, cookie, { config, userId, generation });
};
