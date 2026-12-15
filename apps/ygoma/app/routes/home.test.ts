import { describe, expect, it } from "vitest";
import { loader } from "./home.tsx";

describe("the home loader", () => {
  it("answers from D1 on workerd", async () => {
    expect(await loader()).toEqual({ runtime: "workerd", one: 1 });
  });
});
