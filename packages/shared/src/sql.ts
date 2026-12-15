// Comment, '', "", ``, [], word, then any other character.
// Each quote and comment also matches unterminated, up to the end.
const tokenPattern =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'[^']*(?:''[^']*)*(?:'|$)|"[^"]*(?:""[^"]*)*(?:"|$)|`[^`]*(?:``[^`]*)*(?:`|$)|\[[^\]]*(?:\]|$)|[\w$\u0080-\u{10FFFF}]+|\S/gu;

/**
 * The tokens of SQLite SQL, quotes included, without comments or whitespace.
 */
export const getSqlTokens = (sql: string) => {
  const tokens = sql.match(tokenPattern) ?? [];
  return tokens.filter((token) => !/^(?:--|\/\*)/u.test(token));
};
