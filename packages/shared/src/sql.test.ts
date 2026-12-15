import { describe, expect, it } from "vitest";
import { getSqlTokens, replaceSqlTokens } from "./sql.ts";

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

describe("replaceSqlTokens", () => {
  it("keeps comments, whitespace and token indexes", () => {
    const sql = "a  /* a */ >= 1.5\n-- a\n'a' a";
    const tokens = getSqlTokens(sql);
    const replaced = replaceSqlTokens(sql, (token, index) => {
      expect(token).toBe(tokens[index]);
      return token === "a" ? "b" : token;
    });
    expect(replaced).toBe("b  /* a */ >= 1.5\n-- a\n'a' b");
  });
});
