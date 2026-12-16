import { signOut } from "@acme/app/auth";

export const action = async ({ request }: { request: Request }) => {
  const setCookie = await signOut(request);
  return new Response(null, { headers: { "Set-Cookie": setCookie } });
};
