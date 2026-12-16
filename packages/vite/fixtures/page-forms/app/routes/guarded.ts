import { authMiddleware } from "@acme/app/auth";
import { Outlet } from "react-router";

export const middleware = [authMiddleware];

export default Outlet;
