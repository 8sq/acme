import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { breachedError, isBreached } from "../breaches.server.ts";
import {
  getOrigin,
  readReturnTo,
  redirectTo,
  renderNotFound,
  renderTooLarge,
} from "../flow.server.ts";
import { createPasswordAccount } from "../password-accounts.server.ts";
import { hashPassword } from "../password-hash.server.ts";
import {
  findPasswordConfig,
  readFields,
  renderBusy,
  renderForm,
} from "../password-pages.server.ts";
import {
  checkNewPassword,
  normalizeEmail,
  normalizeUsername,
} from "../password-rules.server.ts";
import { signIn } from "../sessions.server.ts";
import { clearLastLogin } from "../silent.server.ts";

const path = "/auth/sign-up";
const takenErrors = {
  username: "That username is taken.",
  email: "An account already uses that email.",
};

const render = (
  returnTo: string,
  { username = "", email = "", errors = [] as string[] } = {},
) => {
  const fields = [
    {
      name: "username",
      label: "Username",
      autocomplete: "username",
      value: username,
    },
    {
      name: "email",
      label: "Email",
      type: "email" as const,
      autocomplete: "email",
      value: email,
    },
    {
      name: "password",
      label: "Password",
      type: "password" as const,
      autocomplete: "new-password",
    },
    {
      name: "confirmation",
      label: "Password again",
      type: "password" as const,
      autocomplete: "new-password",
    },
  ];
  const title = "Create an account";
  const button = "Create the account";
  const status = errors.length > 0 ? 400 : 200;
  return renderForm({ title, fields, button, returnTo, errors, status });
};

const findSignUpConfig = (...args: Parameters<typeof findPasswordConfig>) => {
  const config = findPasswordConfig(...args);
  return config?.canSignUp ? config : null;
};

export const loader = ({ request, context }: LoaderFunctionArgs) => {
  if (!findSignUpConfig(request, context, path)) return renderNotFound();

  const value = new URL(request.url).searchParams.get("returnTo");
  return render(readReturnTo(value, getOrigin(request)));
};

export const action = async ({ request, context }: ActionFunctionArgs) => {
  const config = findSignUpConfig(request, context, path);
  if (!config) return renderNotFound();

  const fields = await readFields(request, [
    "username",
    "email",
    "password",
    "confirmation",
    "returnTo",
  ]);
  if (fields === null) return renderTooLarge();

  const { username, email, password, confirmation } = fields;
  const returnTo = readReturnTo(fields.returnTo, getOrigin(request));
  const name = normalizeUsername(username);
  const mail = normalizeEmail(email);
  const errors: string[] = [];
  if (name === null) {
    errors.push(
      "A username is 3 to 32 letters, digits, _, . or -, starting with a letter or digit.",
    );
  }
  if (mail === null) errors.push("Enter a valid email address.");
  const identifiers = [username, email];
  const passwordError = checkNewPassword(password, confirmation, identifiers);
  if (passwordError !== null) errors.push(passwordError);
  const checksBreach = errors.length === 0 && config.checksBreaches;
  if (checksBreach && (await isBreached(password))) errors.push(breachedError);
  if (name === null || mail === null || errors.length > 0) {
    return render(returnTo, { username, email, errors });
  }

  const hash = await hashPassword(password, config);
  if (hash === null) return renderBusy();

  const created = await createPasswordAccount(name, mail, hash);
  if (created.userId === null) {
    const takenList = created.taken.map((field) => takenErrors[field]);
    return render(returnTo, { username, email, errors: takenList });
  }

  const cookie = await signIn(request, created.userId);
  return redirectTo(returnTo, [cookie, clearLastLogin()]);
};
