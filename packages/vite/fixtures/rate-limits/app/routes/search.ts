import { rateLimit } from "@acme/app/rate-limit";

export const middleware = [rateLimit("search")];

export const action = () => new Response("searched");
