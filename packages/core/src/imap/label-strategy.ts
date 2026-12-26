// Category-label strategies — mirror an AI category onto the mail server so it
// is visible in the provider's own UI (Gmail, sarv webmail, Thunderbird, …),
// WITHOUT duplicating mail or removing it from the Inbox where the server
// allows. The mechanism is chosen by WHOSE server it is first, capability
// second:
//
//   A. Keyword   — OUR OWN HOST ONLY (sarv.com). STORE +FLAGS (<slug>) in
//                  place: no move, no copy, no duplication, and NOTHING
//                  created — the bare category name IS the label and the sarv
//                  webmail team owns creating and rendering it. No
//                  `Sarv Inbox/` prefix is ever sent to our own server.
//   B. Gmail     — COPY to `Sarv Inbox/<Category>` label mailbox. Gmail treats
//                  copy-to-a-label as "add label": the message keeps its INBOX
//                  label and is NOT duplicated. (Colors are applied separately,
//                  main-side, via the Gmail REST API when the account is OAuth.)
//   C. Folder    — EVERY other host (Outlook, Yahoo, iCloud, Fastmail,
//                  Dovecot, unknown servers): create `Sarv Inbox/<Category>`
//                  and MOVE (leaves Inbox) or COPY (keeps Inbox, but a real
//                  duplicate) — the user picks the trade-off via a setting.
//
// B and C create a category's mailbox with the first mail filed into it, never
// up front, so nothing of ours appears on a server that has no use for it.
//
// So the `Sarv Inbox/` prefix is sent to EVERY host except our own. On a
// third-party server nobody is going to create our categories for us, and the
// prefix is what keeps the labels we do create from passing as the user's own
// folders. A bare keyword there would land in whatever corner of that webmail
// shows custom flags, named by no one — which is why keyword capability alone
// no longer earns the keyword strategy.
//
// Pure IMAP: works with password OR OAuth. Idempotent at the IMAP layer
// (re-applying a keyword / re-copying to an existing Gmail label is a no-op);
// the caller additionally guards re-runs with a local "mirrored" marker.
import { IMAPError, type IIMAPClient } from '../types/imap';
import { mapGmailLabels } from '../utils/gmail-labels';
import { folderLogLabel } from '../utils/log-labels';
import { logger } from '../utils/logger';
import { detectProvider } from '../utils/provider';
import { trimChars } from '../utils/trim-chars';

import { withFolderSelected } from './with-folder';

export type FolderLabelMode = 'copy' | 'move';

/** `none`: on a server with folders the category stays in the app. Marks on the message itself (Gmail, our own server) are still set. */
export type CategoryFiling = FolderLabelMode | 'none';

export interface CategoryLabel {
  /** Keyword-safe identifier, e.g. `finance`, `needs_response`. */
  slug: string;
  /** Human display name, e.g. `Finance`, `Needs Response`. */
  name: string;
}

/** Parent label/folder everything nests under. */
export const SARV_LABEL_PARENT = 'Sarv Inbox';

/**
 * Is this account on OUR OWN mail server?
 *
 * The single question the label mechanism turns on: our host gets bare
 * keywords (the sarv webmail team creates and renders the categories), every
 * other host gets the `Sarv Inbox/` prefix. It also gates the one-time cleanup
 * of the leftover `Sarv Inbox/*` folders an earlier scheme created, because
 * nothing else's mailboxes are ours to remove.
 *
 * Matched against the sarv.com domain EXACTLY — anchored so `mysarv.com`,
 * `sarvodaya.com` and `sarv.com.evil.test` can never trip it.
 */
export function isSarvHost(host: string): boolean {
  return /(^|\.)sarv\.com$/i.test((host || '').trim().toLowerCase());
}

/**
 * Matches the shared parent itself and anything nested under it, whatever the
 * server's hierarchy delimiter. The one definition of "this mailbox is one of
 * ours" for the providers that get the `Sarv Inbox/` prefix.
 */
export function isSarvLabelPath(path: string): boolean {
  return path === SARV_LABEL_PARENT || /^Sarv Inbox[\\/.]/.test(path);
}

/** IMAP keyword atom (no spaces / specials) for the keyword strategy. */
export function keywordForCategory(cat: CategoryLabel): string {
  // trimChars, not /^_+|_+$/g: `_` survives the collapse above, so a name with a
  // long run of underscores made that regex quadratic.
  const base = trimChars((cat.slug || cat.name || '').replace(/[^A-Za-z0-9_]+/g, '_'), '_');
  return base || 'label';
}

/** `Sarv Inbox<delim><Category>` path for the Gmail/folder strategies. */
export function folderPathForCategory(cat: CategoryLabel, delimiter: string): string {
  const leaf = (cat.name || cat.slug || 'Label').replace(new RegExp(`[\\\\${delimiter}]`, 'g'), '-').trim();
  return `${SARV_LABEL_PARENT}${delimiter}${leaf}`;
}

/**
 * DELETE a mailbox, but ONLY once the server has confirmed it holds no mail.
 *
 * IMAP's DELETE destroys the messages in the mailbox, so "I think it's empty"
 * is not good enough: an unreadable STATUS and an empty mailbox are the same
 * silence and opposite facts. A probe that fails — gone already, denied, a
 * connection blip — means "leave it alone", never "it was empty". Returns true
 * only when a mailbox was actually deleted.
 */
export async function deleteIfEmpty(client: IIMAPClient, path: string): Promise<boolean> {
  if (!client.deleteMailbox) return false;
  try {
    const status = await client.getFolderStatus(path);
    // A malformed answer is not a zero: no count means we never learned the
    // count, which is the same "unreadable is not empty" rule as the catch.
    if (typeof status?.messages !== 'number' || status.messages > 0) return false;
  } catch {
    return false; // absent, denied, or unreachable — all mean "don't touch it"
  }
  try {
    await client.deleteMailbox(path);
    return true;
  } catch {
    return false; // non-empty children, or denied — the server said no
  }
}

/**
 * The label mailboxes this connection is known to have, so filing a message
 * sends its COPY or MOVE and not two CREATEs before it. Per client: a mailbox
 * of one account says nothing about another's.
 */
const knownMailboxes = new WeakMap<IIMAPClient, Set<string>>();

/** The label mailboxes were removed (or may have been): create them again when next needed. */
export function forgetLabelMailboxes(client: IIMAPClient): void {
  knownMailboxes.delete(client);
}

/** Create a mailbox the first time it is needed. Returns whether a CREATE was sent. */
async function createOnce(client: IIMAPClient, path: string): Promise<boolean> {
  const known = knownMailboxes.get(client) ?? new Set<string>();
  if (known.has(path)) return false;
  await client.createMailbox(path); // idempotent: "already exists" is success
  knownMailboxes.set(client, known.add(path));
  return true;
}

/**
 * File messages into a category mailbox, creating it (and the parent it nests
 * under) only now, when there is mail for it: nothing of ours appears on the
 * user's server before that. A refused COPY/MOVE into a mailbox we had not just
 * created may mean the user deleted it meanwhile: when the server's own list
 * says so, it is created again and the command sent once more. The refusal alone
 * does not say that nothing was filed. Without the MOVE command a move is a COPY
 * and then a delete, and where only the delete was refused, a repeat files the
 * mail twice.
 */
async function fileInto(client: IIMAPClient, dest: string, send: () => Promise<unknown>): Promise<void> {
  const create = async (): Promise<boolean> => {
    const parent = await createOnce(client, SARV_LABEL_PARENT);
    return await createOnce(client, dest) || parent;
  };
  const justCreated = await create();
  try {
    await send();
  } catch (error) {
    const refused = error instanceof IMAPError && (error.code === 'COPY_FAILED' || error.code === 'MOVE_FAILED');
    if (justCreated || !refused || !await isMissing(client, dest)) throw error;
    forgetLabelMailboxes(client);
    await create();
    await send();
  }
}

/** True only when the server's list has no such mailbox; a list we cannot get says nothing. */
async function isMissing(client: IIMAPClient, path: string): Promise<boolean> {
  try {
    const listed = await client.listMailboxPaths?.();
    // `endsWith`: a server that keeps every folder under INBOX lists it with that prefix.
    return listed !== undefined && !listed.some((name) => name.endsWith(path));
  } catch {
    return false;
  }
}

export interface LabelStrategy {
  readonly kind: 'keyword' | 'gmail' | 'folder';
  /** Apply the category to the given messages (in `folderPath`). */
  apply(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void>;
  /** Remove the category from the given messages. Best-effort. */
  remove(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void>;
  /**
   * One-time cleanup of a label scheme we no longer use, for THIS category.
   * Called from the on-connect pass only (never from `apply`), so it may cost
   * extra round-trips. Optional: a strategy with nothing to migrate omits it.
   */
  migrate?(cat: CategoryLabel): Promise<void>;
  /**
   * Rename the label in place when a category's display name changes. No-op for
   * the keyword strategy (its label is keyed on the stable slug, not the name).
   */
  rename(oldCat: CategoryLabel, newCat: CategoryLabel): Promise<void>;
}

/** Important is native provider state, never a category mailbox to CREATE. */
async function applyNativeImportance(client: IIMAPClient, folderPath: string, uids: number[], on: boolean): Promise<void> {
  await withFolderSelected(client, folderPath, async () => {
    const uidValidity = client.getCurrentMailboxState?.()?.uidValidity;
    if (!client.setImportance || !uidValidity) throw new Error('Native importance sync is unavailable for this mailbox');
    await client.setImportance(uids, on, uidValidity);
  });
}

// ---- A: in-place keyword — OUR OWN HOST ONLY -------------------------------
// The category is applied as an IMAP keyword (STORE +FLAGS) — in place, no move,
// no copy, and NOTHING is created. The label is the bare category name
// (`important`, `needs_response`, `invoices`) with NO `Sarv Inbox/` prefix,
// because on our own server the webmail team creates those categories and
// renders the keyword against them. We flag the mail; they show it.
//
// Every OTHER provider goes through the Gmail or folder strategy, where the
// label IS a mailbox and carries the `Sarv Inbox/` prefix — there the prefix is
// what stops our labels from passing as the user's own folders, and there is no
// one on the far side to name a bare keyword.
//
// Reached only via `resolveLabelStrategy`, which constructs this strategy for a
// sarv host and nothing else — so every method here may assume it is on ours.
//
// An interim scheme did CREATE registration folders on Sarv, nested under
// "Sarv Inbox" (e.g. "Sarv Inbox/Finance"). They matched no keyword, so they
// surfaced nothing and only littered the sidebar. `migrate()` prunes that tree
// — but only mailboxes the server CONFIRMS are empty (see deleteIfEmpty).
class KeywordStrategy implements LabelStrategy {
  readonly kind = 'keyword' as const;
  private delimiter?: string;
  constructor(private client: IIMAPClient) {}
  async apply(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void> {
    if (cat.slug === 'important') return applyNativeImportance(this.client, folderPath, uids, true);
    // UIDs are only meaningful in the mailbox they came from, so the STORE must
    // land in the mailbox this select opened — hence the held selection rather
    // than select-then-store (a concurrent re-select in the gap would flag
    // whatever messages happen to hold those UIDs in some other folder).
    await withFolderSelected(this.client, folderPath, () =>
      this.client.addFlags(uids, [keywordForCategory(cat)]));
  }
  async remove(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void> {
    if (cat.slug === 'important') return applyNativeImportance(this.client, folderPath, uids, false);
    await withFolderSelected(this.client, folderPath, () =>
      this.client.removeFlags(uids, [keywordForCategory(cat)]));
  }
  /**
   * Undo the interim nested scheme on our own host: drop `Sarv Inbox/<Category>`
   * and, once the last one is gone, the now-childless `Sarv Inbox` parent.
   *
   * Runs from the on-connect pass only — NOT from `apply()` — so tagging a
   * message stays a single STORE and never pays for a one-time cleanup.
   */
  async migrate(cat: CategoryLabel): Promise<void> {
    if (cat.slug === 'important') return;
    if (this.delimiter === undefined) this.delimiter = (await this.client.getHierarchyDelimiter?.()) ?? '/';
    const nested = folderPathForCategory(cat, this.delimiter);
    if (await deleteIfEmpty(this.client, nested)) {
      logger.info(`[LabelStrategy] removed nested label "${folderLogLabel(nested)}" (keyword labels need no folder)`);
    }
    // The parent goes only once nothing is left under it — CHECKED, not assumed.
    // Plenty of servers will happily DELETE a mailbox that still has inferiors
    // and take the whole subtree with it, so "the last category just migrated"
    // is not a safe stand-in for "this node is childless".
    if (await this.parentIsChildless() && await deleteIfEmpty(this.client, SARV_LABEL_PARENT)) {
      logger.info(`[LabelStrategy] removed the now-empty "${SARV_LABEL_PARENT}" parent`);
    }
  }
  /** True only when the server LISTS nothing under the parent. Unknown → false. */
  private async parentIsChildless(): Promise<boolean> {
    if (!this.client.listMailboxPaths) return false;
    try {
      const paths = await this.client.listMailboxPaths();
      return !paths.some((p) => p !== SARV_LABEL_PARENT && isSarvLabelPath(p));
    } catch {
      return false;
    }
  }
  async rename(_oldCat: CategoryLabel, _newCat: CategoryLabel): Promise<void> {
    // The keyword is the stable slug, not the display name, so a rename doesn't
    // change it. No-op.
  }
}

// ---- B: Gmail label (copy = add label, stays in Inbox, no dupe) ------------
class GmailLabelStrategy implements LabelStrategy {
  readonly kind = 'gmail' as const;
  private delimiter?: string;
  private labelSnapshot = new Map<string, Promise<Array<{ uid: number; labels?: string[] }>>>();
  constructor(private client: IIMAPClient) {}
  private async path(cat: CategoryLabel): Promise<string> {
    if (this.delimiter === undefined) this.delimiter = (await this.client.getHierarchyDelimiter?.()) ?? '/';
    return folderPathForCategory(cat, this.delimiter);
  }
  private labels(folderPath: string, uids: number[]): Promise<Array<{ uid: number; labels?: string[] }>> {
    const key = `${folderPath}:${uids.join(',')}`;
    let snapshot = this.labelSnapshot.get(key);
    if (!snapshot) {
      snapshot = withFolderSelected(this.client, folderPath, async () => {
        const requested = new Set(uids);
        const rows = (await this.client.fetchFlagsOnly(uids, undefined, folderPath)).filter((row) => requested.has(row.uid));
        if (new Set(rows.map((row) => row.uid)).size !== requested.size) {
          throw new IMAPError('A selected message no longer exists; sync this folder and try again', 'MESSAGE_NOT_FOUND');
        }
        return rows;
      });
      this.labelSnapshot.set(key, snapshot);
    }
    return snapshot;
  }
  private matches(label: string, cat: CategoryLabel): boolean {
    return mapGmailLabels([label], { knownCategories: [cat] }).categories.includes(cat.slug);
  }
  async apply(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void> {
    if (cat.slug === 'important') return applyNativeImportance(this.client, folderPath, uids, true);
    const existing = await this.labels(folderPath, uids);
    const needed = uids.filter((uid) => !existing.find((row) => row.uid === uid)?.labels?.some((label) => this.matches(label, cat)));
    if (!needed.length) return;
    // The PARENT label comes first so Gmail nests the children under it
    // (`Sarv Inbox` ▸ `Meetings`) instead of showing flat `Sarv Inbox/Meetings`.
    const label = await this.path(cat);
    await fileInto(this.client, label, () => withFolderSelected(this.client, folderPath, () =>
      this.client.copyMessages(needed, label))); // Gmail: adds the label, keeps INBOX, no duplicate
    for (const row of existing) if (needed.includes(row.uid)) row.labels = [...(row.labels ?? []), label];
  }
  async remove(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void> {
    if (cat.slug === 'important') return applyNativeImportance(this.client, folderPath, uids, false);
    // Remove the Gmail label in place via STORE -X-GM-LABELS (no delete, message
    // stays in All Mail). Works off the INBOX uid — no need for the label
    // mailbox's own uid. Remove the actual matching provider/custom label too,
    // otherwise it would reappear at the next server refresh.
    if (!this.client.removeGmailLabels) throw new Error('Gmail label removal is unavailable');
    const label = await this.path(cat);
    await withFolderSelected(this.client, folderPath, async () => {
      for (const row of await this.labels(folderPath, uids)) {
        const matching = new Set([label, ...(row.labels ?? []).filter((raw) => this.matches(raw, cat))]);
        await this.client.removeGmailLabels!([row.uid], [...matching]);
        row.labels = (row.labels ?? []).filter((raw) => !matching.has(raw));
      }
    });
  }
  async rename(oldCat: CategoryLabel, newCat: CategoryLabel): Promise<void> {
    if (oldCat.slug === 'important' || newCat.slug === 'important') return;
    if (!this.client.renameMailbox) return;
    await this.client.renameMailbox(await this.path(oldCat), await this.path(newCat));
  }
}

// ---- C: folder (move or copy per setting) ----------------------------------
class FolderStrategy implements LabelStrategy {
  readonly kind = 'folder' as const;
  private delimiter?: string;
  constructor(private client: IIMAPClient, private mode: CategoryFiling) {}
  private async path(cat: CategoryLabel): Promise<string> {
    if (this.delimiter === undefined) this.delimiter = (await this.client.getHierarchyDelimiter?.()) ?? '/';
    return folderPathForCategory(cat, this.delimiter);
  }
  async apply(folderPath: string, uids: number[], cat: CategoryLabel): Promise<void> {
    if (cat.slug === 'important') return applyNativeImportance(this.client, folderPath, uids, true);
    if (this.mode === 'none') return;
    const dest = await this.path(cat);
    await fileInto(this.client, dest, () => withFolderSelected(this.client, folderPath, async () => {
      if (this.mode === 'move') {
        await this.client.moveMessages(uids, dest); // leaves the inbox, no duplicate
      } else {
        await this.client.copyMessages(uids, dest); // keeps the inbox, but a real duplicate
      }
    }));
  }
  async remove(_folderPath: string, _uids: number[], _cat: CategoryLabel): Promise<void> {
    if (_cat.slug === 'important') return applyNativeImportance(this.client, _folderPath, _uids, false);
    logger.debug('[LabelStrategy] folder remove is a no-op in v1');
  }
  async rename(oldCat: CategoryLabel, newCat: CategoryLabel): Promise<void> {
    if (oldCat.slug === 'important' || newCat.slug === 'important') return;
    if (!this.client.renameMailbox) return;
    await this.client.renameMailbox(await this.path(oldCat), await this.path(newCat));
  }
}

/**
 * Pick the label mechanism for this account: Gmail → native labels; OUR OWN
 * host → in-place keyword, no prefix; every other host → `Sarv Inbox/` folders
 * (move/copy per the user's setting).
 *
 * The keyword strategy is gated on the HOST, not on `supportsKeywords`. Plenty
 * of third-party servers accept custom keywords (Fastmail, most Dovecot), but
 * only our own webmail turns one into a category the user can see — anywhere
 * else the keyword is a flag nobody named, so those accounts get the prefixed
 * mailbox instead. `supportsKeywords` stays on the client as a capability
 * probe; the label choice no longer consults it.
 */
export async function resolveLabelStrategy(
  client: IIMAPClient,
  host: string,
  folderMode: CategoryFiling,
): Promise<LabelStrategy> {
  const provider = detectProvider(host);
  if (provider === 'gmail' || client.supportsGmailLabels?.()) {
    return new GmailLabelStrategy(client);
  }
  if (isSarvHost(host)) {
    return new KeywordStrategy(client);
  }
  return new FolderStrategy(client, folderMode);
}
