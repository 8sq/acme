import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  RouterContextProvider,
} from "react-router";
import { checkLimit } from "../../rate-limit/limiter.server.ts";
import { breachedError, isBreached } from "../breaches.server.ts";
import { serializeDeviceCookie } from "../devices.server.ts";
import {
  clearCookie,
  redirectTo,
  renderNotFound,
  renderTooLarge,
} from "../flow.server.ts";
import { getUser } from "../lookup.server.ts";
import {
  changePassword,
  findUserPasswordAccount,
  getNextGeneration,
} from "../password-accounts.server.ts";
import { hashPassword, verifyPassword } from "../password-hash.server.ts";
import {
  findPasswordConfig,
  readFields,
  renderBusy,
  renderForm,
} from "../password-pages.server.ts";
import { checkNewPassword } from "../password-rules.server.ts";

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

const findSignedInUser = async (
  request: Request,
  context: Readonly<RouterContextProvider>,
) => {
  const config = findPasswordConfig(request, context, path);
  const user = config && (await getUser(context));
  return config && user ? { config, user } : null;
};

// Never for OIDC users: a password would become a second way into them.
export const loader = async ({ request, context }: LoaderFunctionArgs) => {
  const signedIn = await findSignedInUser(request, context);
  const account = signedIn && (await findUserPasswordAccount(signedIn.user.id));
  return account ? render() : renderNotFound();
};

export const action = async ({ request, context }: ActionFunctionArgs) => {
  const signedIn = await findSignedInUser(request, context);
  if (!signedIn) return renderNotFound();

  const { config, user } = signedIn;
  const refusal = await checkLimit(context, "auth-password-change", user.id);
  if (refusal) return refusal;

  const account = await findUserPasswordAccount(user.id);
  if (!account) return renderNotFound();

  const fields = await readFields(request, [
    "current",
    "password",
    "confirmation",
  ]);
  if (fields === null) return renderTooLarge();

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
    const clearSession = clearCookie("session");
    return redirectTo("/auth/sign-in", [clearSession]);
  }

  const generation = getNextGeneration(account);
  const device = serializeDeviceCookie(config, account.userId, generation);
  return redirectTo("/", [cookie, device]);
};
