// Comment, '', "", ``, [], word, then any other character.
// Each quote and comment also matches unterminated, up to the end.
const tokenPattern =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'[^']*(?:''[^']*)*(?:'|$)|"[^"]*(?:""[^"]*)*(?:"|$)|`[^`]*(?:``[^`]*)*(?:`|$)|\[[^\]]*(?:\]|$)|[\w$\u0080-\u{10FFFF}]+|\S/gu;

const isComment = (token: string) => /^(?:--|\/\*)/u.test(token);

/**
 * The tokens of SQLite SQL, quotes included, without comments or whitespace.
 */
export const getSqlTokens = (sql: string) => {
  const tokens = sql.match(tokenPattern) ?? [];
  return tokens.filter((token) => !isComment(token));
};

/**
 * `sql` with each token replaced; comments and whitespace stay.
 *
 * @param replace Gets each token and its index in `getSqlTokens()`.
 */
export const replaceSqlTokens = (
  sql: string,
  replace: (token: string, index: number) => string,
) => {
  let index = -1;
  return sql.replaceAll(tokenPattern, (token) => {
    if (isComment(token)) return token;

    index += 1;
    return replace(token, index);
  });
};
