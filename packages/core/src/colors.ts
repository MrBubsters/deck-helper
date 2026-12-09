/** Mana colors. No imports, so any module (and the browser) can use it. */

/** Canonical WUBRG order: "RB" -> "BR". Anything that is not one of W, U, B, R, G is dropped. */
export const colorKey = (colors: Iterable<string> | string): string => {
  const set = new Set(colors);
  return [..."WUBRG"].filter((c) => set.has(c)).join("");
};
