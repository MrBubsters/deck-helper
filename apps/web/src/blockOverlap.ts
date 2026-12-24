/** A card that is in two or more blocks, with those blocks' names in the deck's block order. */
export interface OverlapRow {
  name: string;
  blocks: string[];
}

/**
 * The cards that sit in two or more blocks. Rows with the most blocks come first, then cards that share the
 * same set of blocks stay together (ordered by where those blocks sit in the deck), then by name.
 * With `focus`, only the cards in that block are returned.
 */
export function overlapRows(blocks: Array<{ name: string; cards: string[] }>, focus?: string | null): OverlapRow[] {
  const order = new Map(blocks.map((b, i) => [b.name, i]));
  const blocksOfCard = new Map<string, string[]>();
  for (const b of blocks) {
    for (const card of new Set(b.cards)) blocksOfCard.set(card, [...(blocksOfCard.get(card) ?? []), b.name]);
  }
  const rows = [...blocksOfCard]
    .map(([name, of]) => ({ name, blocks: of }))
    .filter((r) => r.blocks.length > 1 && (!focus || r.blocks.includes(focus)));
  const positions = (r: OverlapRow) => r.blocks.map((b) => order.get(b)!);
  return rows.sort((a, b) => {
    if (a.blocks.length !== b.blocks.length) return b.blocks.length - a.blocks.length;
    const pa = positions(a), pb = positions(b);
    for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return a.name.localeCompare(b.name);
  });
}

/** How many of the rows each block appears in: the number of cards it shares with other blocks. */
export function sharedCounts(rows: OverlapRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of rows) for (const b of r.blocks) counts[b] = (counts[b] || 0) + 1;
  return counts;
}

/**
 * The blocks to show as columns: those that share at least one card, the block with the most shared cards
 * first (ties keep the deck's block order). `unshared` names the blocks left out because they share none.
 */
export function overlapColumns<B extends { name: string; cards: string[] }>(blocks: B[]): { columns: B[]; unshared: string[]; shared: Record<string, number> } {
  const shared = sharedCounts(overlapRows(blocks));
  const columns = blocks.filter((b) => shared[b.name]).sort((a, b) => shared[b.name] - shared[a.name]);
  return { columns, unshared: blocks.filter((b) => !shared[b.name]).map((b) => b.name), shared };
}

/**
 * The mana symbols that mark a card in the Overlap view, from its mana cost ("{2}{G}{W}" -> ["G", "W"]): each
 * different colored symbol once, in cost order (hybrid and Phyrexian symbols count as colored). Generic mana
 * is never shown as a number: a cost with no colored symbol gives the colorless symbol ("{4}" -> ["C"],
 * "{X}{X}" -> ["C"]). Only the front face of a two-faced cost is used. No cost (a land) gives [].
 */
export function markSymbols(manaCost: string | null | undefined): string[] {
  const tokens = Array.from((manaCost ?? "").split(" // ")[0].matchAll(/\{([^}]+)\}/g), (m) => m[1]);
  const colored = tokens.filter((t) => /[WUBRG]/.test(t));
  if (colored.length) return [...new Set(colored)];
  return tokens.length ? ["C"] : [];
}
