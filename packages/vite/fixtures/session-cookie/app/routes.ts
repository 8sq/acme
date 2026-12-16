import { defineRoutes } from "@acme/app/router";
import { route } from "@react-router/dev/routes";

export default defineRoutes([route("sign-out", "routes/sign-out.ts")]);
