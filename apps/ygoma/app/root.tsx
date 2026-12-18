import {
  authMiddleware,
  getAuthProviders,
  getPasswordLogin,
  getUser,
} from "@acme/app/auth";
import type { ReactNode } from "react";
import {
  Links,
  type LoaderFunctionArgs,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLoaderData,
  useLocation,
} from "react-router";

export const middleware = [authMiddleware];

export const loader = async ({ context }: LoaderFunctionArgs) => {
  return {
    user: await getUser(context),
    providers: getAuthProviders(),
    passwordLogin: getPasswordLogin(),
  };
};

export function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

// Plain forms: the browser follows the redirect to the provider itself.
function Header() {
  const { user, providers, passwordLogin } = useLoaderData<typeof loader>();
  const { pathname, search } = useLocation();
  const returnTo = `${pathname}${search}`;

  if (user) {
    return (
      <header>
        <span>{user.name ?? user.email ?? "Signed in"}</span>
        <form method="post" action="/auth/sign-out">
          <button type="submit">Sign out</button>
        </form>
      </header>
    );
  }

  const query = `?returnTo=${encodeURIComponent(returnTo)}`;
  return (
    <header>
      {providers.map(({ name, label }) => (
        <form key={name} method="post" action={`/auth/${name}/start`}>
          <input type="hidden" name="returnTo" value={returnTo} />
          <button type="submit">Sign in with {label}</button>
        </form>
      ))}
      {passwordLogin && <a href={`/auth/sign-in${query}`}>Sign in</a>}
      {passwordLogin?.canSignUp && (
        <a href={`/auth/sign-up${query}`}>Create an account</a>
      )}
    </header>
  );
}

export default function App() {
  return (
    <>
      <Header />
      <Outlet />
    </>
  );
}
