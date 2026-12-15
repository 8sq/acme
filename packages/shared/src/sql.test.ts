import { describe, expect, it } from "vitest";
import { getSqlTokens } from "./sql.ts";

describe("getSqlTokens", () => {
  it.each([
    { sql: "select a.b, 1", tokens: ["select", "a", ".", "b", ",", "1"] },
    { sql: "'it''s; ' \"a\"\"b\"", tokens: ["'it''s; '", '"a""b"'] },
    { sql: "`a``b` [c;d]", tokens: ["`a``b`", "[c;d]"] },
    { sql: "a -- b;\nc /* d;\n */ e", tokens: ["a", "c", "e"] },
    { sql: "joueur_é$1", tokens: ["joueur_é$1"] },
    { sql: "a 'b; c", tokens: ["a", "'b; c"] },
    { sql: "a /* b; c", tokens: ["a"] },
    { sql: "", tokens: [] },
  ])("splits $sql", ({ sql, tokens }) => {
    expect(getSqlTokens(sql)).toEqual(tokens);
  });
});
