import type { ActionFunctionArgs } from "react-router";

export const action = ({ request }: ActionFunctionArgs) => {
  request.signal.addEventListener("abort", () => {
    console.log("the echo was aborted");
  });
  return new Response(request.body);
};
