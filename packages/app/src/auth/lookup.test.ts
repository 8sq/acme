import { RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { lookupContext, lookUpSession } from "./lookup.server.ts";

describe("lookUpSession", () => {
  it("throws without authMiddleware, never passing for a failed lookup", async () => {
    const context = new RouterContextProvider();

    await expect(lookUpSession(context)).rejects.toThrow(
      "needs authMiddleware on the root route",
    );
  });

  it("throws when first called after the loaders returned", async () => {
    const context = new RouterContextProvider();
    const request = new Request("http://ygoma.test/");
    context.set(lookupContext, { request, isClosed: true });

    await expect(lookUpSession(context)).rejects.toThrow(
      "came after the loaders and actions returned",
    );
  });
});
