import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  RouterContextProvider,
} from "react-router";
import { breachedError, isBreached } from "../breaches.server.ts";
import { redirectTo, renderNotFound, renderTooLarge } from "../flow.server.ts";
import { getUser } from "../middleware.server.ts";
import {
  changePassword,
  findUserPasswordAccount,
} from "../password-accounts.server.ts";
import { hashPassword, verifyPassword } from "../password-hash.server.ts";
import {
  findPasswordConfig,
  readFields,
  renderBusy,
  renderForm,
} from "../password-pages.server.ts";
import { checkNewPassword } from "../password-rules.server.ts";
import { serializeCookie } from "../sessions.server.ts";

const path = "/auth/password";

const render = (errors: string[] = []) => {
  const status = errors.length > 0 ? 400 : 200;
  const fields = [
    {
      name: "current",
      label: "Current password",
      type: "password" as const,
      autocomplete: "current-password",
    },
    {
      name: "password",
      label: "New password",
      type: "password" as const,
      autocomplete: "new-password",
    },
    {
      name: "confirmation",
      label: "New password again",
      type: "password" as const,
      autocomplete: "new-password",
    },
  ];
  const title = "Change your password";
  const button = "Change the password";
  return renderForm({ title, fields, button, errors, status });
};

// Never for OIDC users: a password would become a second way into them.
const findSignedInAccount = async (
  request: Request,
  context: Readonly<RouterContextProvider>,
) => {
  const config = findPasswordConfig(request, context, path);
  const user = config && (await getUser(context));
  const account = user ? await findUserPasswordAccount(user.id) : null;
  return config && account ? { config, account } : null;
};

export const loader = async ({ request, context }: LoaderFunctionArgs) => {
  return (await findSignedInAccount(request, context))
    ? render()
    : renderNotFound();
};

export const action = async ({ request, context }: ActionFunctionArgs) => {
  const found = await findSignedInAccount(request, context);
  if (!found) return renderNotFound();

  const fields = await readFields(request, [
    "current",
    "password",
    "confirmation",
  ]);
  if (fields === null) return renderTooLarge();

  const { config, account } = found;
  const { current, password, confirmation } = fields;
  const identifiers = [account.username, account.email];
  const passwordError = checkNewPassword(password, confirmation, identifiers);
  if (passwordError !== null) return render([passwordError]);

  const verification = await verifyPassword(
    current,
    account.passwordHash,
    config,
  );
  if (verification.result === "busy") return renderBusy();
  if (verification.result !== "match") {
    return render(["The current password is wrong."]);
  }
  if (config.checksBreaches && (await isBreached(password))) {
    return render([breachedError]);
  }

  const hash = await hashPassword(password, config);
  if (hash === null) return renderBusy();

  const cookie = await changePassword(request, account, hash);
  // Another change won and ended this session too.
  if (cookie === null) {
    const clearSession = serializeCookie("session", "", 0);
    return redirectTo("/auth/sign-in", [clearSession]);
  }

  return redirectTo("/", [cookie]);
};
