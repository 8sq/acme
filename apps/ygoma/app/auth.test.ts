import { findOrCreateUser } from "@acme/app/auth";
import { describe, expect, it } from "vitest";

describe("the test database", () => {
  it("starts migrated, so a user can be created and read", async () => {
    const login = { provider: "google", subject: "1" };
    const created = await findOrCreateUser({ ...login, name: "Ada" });
    const found = await findOrCreateUser(login);

    expect(found).toEqual({ id: created.id, name: "Ada", email: null });
  });
});
