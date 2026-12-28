/**
 * Whose the mail is that waits to leave the inbox while the one after it is
 * being read (`loadMailAfterOpen`). An action asks for the account when it
 * runs, from the row on screen, or else the active account: a user who opened
 * another account in that moment had their Archive sent there, where this mail
 * is not.
 */
const owners = new Map<string, string>();

export const ownerOfLeavingMail = (emailId: string): string | undefined => owners.get(emailId);

/** Note it now, run `act` when the user may be somewhere else, and forget it once that is done. */
export async function asOwnedNow<T>(ids: readonly string[], accountIdFor: (id: string) => string | undefined, act: () => T | Promise<T>): Promise<T> {
  const noted = ids.map((id) => [id, accountIdFor(id)] as const);
  for (const [id, accountId] of noted) if (accountId) owners.set(id, accountId);
  try { return await act(); } finally { for (const id of ids) owners.delete(id); }
}
