// Where a text holds the most distinct words of a search's queries: the one rule session excerpts and library
// excerpts share, so both open where a reader can judge the match. Pure; counts code points, so a window never splits
// a character.

/**
 * The code-point index in text of the query word that opens the stretch of span code points holding the most distinct
 * query words, the earliest such stretch; 0 when text holds none (densestWord). Pure.
 */
export function densestStart(text: string, queries: readonly string[], span: number): number {
  return densestWord(text, queries, span)?.at ?? 0;
}

/**
 * The query word that opens the stretch of span code points holding the most distinct query words, the earliest such
 * stretch: its code-point index in text and its length in code points of text; null when text holds none. Query words
 * are the queries' NFKC lowercase words split at whitespace, punctuation and symbols, matched case-insensitively with
 * each character lowercased on its own; only when none occurs, the first two characters of words longer than two, for
 * partial CJK matches. Pure; time grows with the text and the number of occurrences.
 */
export function densestWord(
  text: string,
  queries: readonly string[],
  span: number,
): { at: number; length: number } | null {
  const lowered = Array.from(text, (c) => c.toLowerCase());
  const haystack = lowered.join("");
  const starts: number[] = [];
  let offset = 0;
  for (const c of lowered) {
    starts.push(offset);
    offset += c.length;
  }
  const pointAt = (unit: number) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] ?? 0) <= unit) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const words = [
    ...new Set(
      queries.flatMap((query) =>
        query
          .normalize("NFKC")
          .toLowerCase()
          .split(/[\s\p{P}\p{S}]+/u)
          .filter((word) => word !== ""),
      ),
    ),
  ];
  // An occurrence's length counts the code points of text its units cover, which lowercasing may have lengthened.
  const occurrences = (list: readonly string[]) =>
    list
      .flatMap((word, index) => {
        const found: { at: number; length: number; word: number }[] = [];
        for (let at = haystack.indexOf(word); at >= 0; at = haystack.indexOf(word, at + word.length)) {
          const first = pointAt(at);
          found.push({ at: first, length: pointAt(at + word.length - 1) - first + 1, word: index });
        }
        return found;
      })
      .sort((a, b) => a.at - b.at);
  let found = occurrences(words);
  if (found.length === 0)
    found = occurrences(words.filter((w) => [...w].length > 2).map((w) => [...w].slice(0, 2).join("")));
  if (found.length === 0) return null;
  // A sliding window over the occurrences, counting the distinct words inside it.
  let best = 0;
  let bestCount = 0;
  const inWindow = new Map<number, number>();
  let right = 0;
  for (let left = 0; left < found.length; left++) {
    const from = found[left]?.at ?? 0;
    while (right < found.length && (found[right]?.at ?? 0) < from + span) {
      const word = found[right]?.word ?? 0;
      inWindow.set(word, (inWindow.get(word) ?? 0) + 1);
      right++;
    }
    if (inWindow.size > bestCount) {
      bestCount = inWindow.size;
      best = left;
    }
    const word = found[left]?.word ?? 0;
    const count = (inWindow.get(word) ?? 1) - 1;
    if (count === 0) inWindow.delete(word);
    else inWindow.set(word, count);
  }
  const { at, length } = found[best] ?? { at: 0, length: 0 };
  return { at, length };
}
