import { parsePublicOrigin } from "./public-origin.ts";

export const runtime = {
  name: "node",
  publicOrigin: parsePublicOrigin(process.env.PUBLIC_ORIGIN),
};
