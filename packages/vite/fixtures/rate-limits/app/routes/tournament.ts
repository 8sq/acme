import { limit } from "@acme/app/rate-limit";
import type { ActionFunctionArgs } from "react-router";

export const action = async ({ context }: ActionFunctionArgs) => {
  const refused = await limit(context, "create-tournament", { key: "t1" });
  return refused ?? new Response("created");
};
