/**
 * Browser storage keys for state that belongs to one account's decks (e.g. the combo pieces in hand for a deck).
 * Two accounts on one browser can each have a deck with the same slug, so on a hosted server the key carries the
 * account id; without accounts (local use) it stays the plain key, so state saved before accounts keeps working.
 */
export function accountKey(base: string, account: string | null): string {
  return account ? `${base}@${account}` : base;
}
