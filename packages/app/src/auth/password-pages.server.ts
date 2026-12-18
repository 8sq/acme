import type { RouterContextProvider } from "react-router";
import { escapeHtml, readForm, renderPage } from "./flow.server.ts";
import { checkAuthMiddleware } from "./middleware.server.ts";
import type { PasswordConfig } from "./password-config.server.ts";
import { getAuthConfig } from "./providers.server.ts";

interface Field {
  name: string;
  label: string;
  type?: "text" | "email" | "password";
  autocomplete: string;
  value?: string;
}

// Null when password sign-in is off, or the path is not exactly `path`.
// React Router also matches other letter cases and a trailing `/`.
export const findPasswordConfig = (
  request: Request,
  context: Readonly<RouterContextProvider>,
  path: string,
): PasswordConfig | null => {
  checkAuthMiddleware(context, path);
  const { password } = getAuthConfig();
  return new URL(request.url).pathname === path ? password : null;
};

export const readFields = async <Name extends string>(
  request: Request,
  names: Name[],
) => {
  const form = await readForm(request);
  if (form === null) return null;

  const entries = names.map((name) => [name, form.get(name) ?? ""] as const);
  return Object.fromEntries(entries) as Record<Name, string>;
};

// Passwords are never echoed: only fields with a value get one.
const renderField = ({
  name,
  label,
  type = "text",
  autocomplete,
  value,
}: Field) => {
  const valueAttribute =
    value === undefined ? "" : ` value="${escapeHtml(value)}"`;
  return `<p><label>${label} <input name="${name}" type="${type}" autocomplete="${autocomplete}" required${valueAttribute}></label></p>`;
};

export const renderForm = (options: {
  title: string;
  fields: Field[];
  button: string;
  returnTo?: string;
  errors?: string[];
  footer?: string;
  status?: number;
}) => {
  const { title, fields, button, returnTo, errors = [], footer = "" } = options;
  const errorList = errors.map((error) => `<li>${escapeHtml(error)}</li>`);
  const errorHtml = errors.length > 0 ? `<ul>${errorList.join("")}</ul>` : "";
  const hidden =
    returnTo === undefined
      ? ""
      : `<input type="hidden" name="returnTo" value="${escapeHtml(returnTo)}">`;
  const body = `<h1>${title}</h1>${errorHtml}
<form method="post">${hidden}
${fields.map((field) => renderField(field)).join("\n")}
<p><button>${button}</button></p>
</form>${footer}`;
  return renderPage(title, body, options.status);
};

export const renderBusy = () => {
  const body =
    "<h1>Busy</h1><p>Too many sign-ins at once. Try again in a moment.</p>";
  return renderPage("Busy", body, 503);
};
