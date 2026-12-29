import { defineRoutes } from "@acme/app/router";
import { layout, route } from "@react-router/dev/routes";

export default defineRoutes([
  route("page", "routes/page.ts"),
  route("resource", "routes/resource.ts"),
  route("echo", "routes/echo.ts"),
  layout("routes/guarded.ts", [
    route("guarded/page", "routes/page.ts", { id: "guarded-page" }),
    route("guarded/resource", "routes/resource.ts", { id: "guarded-resource" }),
  ]),
]);
