import { defineRoutes } from "@acme/app/router";
import { route } from "@react-router/dev/routes";

export default defineRoutes([
  route("search", "routes/search.ts"),
  route("tournament", "routes/tournament.ts"),
]);
