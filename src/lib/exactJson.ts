/**
 * JSON whose integers may not fit a JavaScript number, such as 64-bit ids:
 * JSON.parse would round them. They are parsed as marked strings instead.
 */

// A private-use character, which no real text should hold.
const MARK = '\uE000';
const STRING_OR_INTEGER = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** JSON.parse with the integers it would round kept as marked strings. */
function parseExact(text: string): unknown {
  return JSON.parse(
    text.replace(STRING_OR_INTEGER, (token) =>
      /^-?[1-9]\d*$/.test(token) && !Number.isSafeInteger(Number(token))
        ? `"${MARK}${token}"`
        : token
    )
  );
}

/** Text made from a parseExact value, with the marked integers as numbers. */
function unmark(text: string): string {
  return text.replace(new RegExp(`"?${MARK}(-?\\d+)"?`, 'g'), '$1');
}

export { parseExact, unmark };
