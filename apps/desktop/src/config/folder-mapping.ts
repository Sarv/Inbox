// Folder Mapping Configuration (Browser-safe copy)
// Mirrors @sarvinbox/core/config/folder-mapping.ts for the renderer process.
//
// Resolution strategy: IMAP SPECIAL-USE (RFC 6154) → known path → name
// heuristic. Use classifyFolder/findFolderByType to identify Drafts/Sent/
// Trash/Spam/Archive across Gmail, Outlook/Exchange, iCloud, Fastmail, Yahoo,
// and generic IMAP servers rather than hardcoding "[Gmail]/..." paths.

export type StandardFolderType =
  | 'inbox'
  | 'sent'
  | 'drafts'
  | 'trash'
  | 'spam'
  | 'archive'
  | 'starred'
  | 'important';

export const SPECIAL_USE_TO_TYPE: Record<string, StandardFolderType> = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Drafts': 'drafts',
  '\\Trash': 'trash',
  '\\Junk': 'spam',
  '\\Flagged': 'starred',
  '\\Archive': 'archive',
  '\\All': 'archive',
  '\\Important': 'important',
};

export const STANDARD_FOLDER_MAP: Record<StandardFolderType, string[]> = {
  inbox: ['INBOX', 'Inbox'],
  sent: ['[Gmail]/Sent Mail', 'Sent Items', 'Sent Messages', 'Sent'],
  drafts: ['[Gmail]/Drafts', 'Drafts', 'Draft'],
  trash: ['[Gmail]/Trash', '[Gmail]/Bin', 'Deleted Items', 'Deleted Messages', 'Trash', 'Deleted'],
  spam: ['[Gmail]/Spam', 'Junk E-mail', 'Junk Email', 'Bulk Mail', 'Spam', 'Junk'],
  archive: ['[Gmail]/All Mail', 'Archive', 'All Mail', 'Archives'],
  starred: ['[Gmail]/Starred', 'Starred', 'Flagged'],
  important: ['[Gmail]/Important', 'Important'],
};

const NAME_HEURISTICS: Array<{ type: StandardFolderType; test: (lc: string) => boolean }> = [
  { type: 'drafts',    test: (n) => n === 'drafts' || n === 'draft' },
  { type: 'sent',      test: (n) => n === 'sent' || n === 'sent mail' || n === 'sent items' || n === 'sent messages' },
  { type: 'trash',     test: (n) => n === 'trash' || n === 'bin' || n === 'deleted' || n === 'deleted items' || n === 'deleted messages' },
  { type: 'spam',      test: (n) => n === 'spam' || n === 'junk' || n === 'junk email' || n === 'junk e-mail' || n === 'bulk mail' },
  { type: 'archive',   test: (n) => n === 'archive' || n === 'archives' || n === 'all mail' },
  { type: 'starred',   test: (n) => n === 'starred' || n === 'flagged' },
  { type: 'important', test: (n) => n === 'important' },
  { type: 'inbox',     test: (n) => n === 'inbox' },
];

export interface ClassifiableFolder {
  path: string;
  name?: string;
  specialUse?: string | null;
  // Optional sync state, present on a stored FolderRecord and absent on a bare
  // LIST entry — see isSamePhysicalMailbox.
  uidValidity?: number | null;
  /** Rows TAGGED with this folder — counts a shared message under every name. */
  totalCount?: number | null;
  /**
   * Rows FILED here (primary `folder_id`), counted once. Attached by the main
   * process for contested roles only; absent means "not measured". Mirrors
   * core's ClassifiableFolder.ownedCount — the count that separates two names
   * for one mailbox, where the tag count reads full under both.
   */
  ownedCount?: number | null;
  serverMessageCount?: number | null;
}

export function classifyFolder(folder: ClassifiableFolder): StandardFolderType | null {
  if (folder.specialUse) {
    const type = SPECIAL_USE_TO_TYPE[folder.specialUse];
    if (type) return type;
  }
  for (const [type, paths] of Object.entries(STANDARD_FOLDER_MAP)) {
    if (paths.some(p => p === folder.path)) return type as StandardFolderType;
  }
  const lastSeg = (folder.path.split('/').pop() || folder.name || '').toLowerCase().trim();
  if (lastSeg) {
    for (const h of NAME_HEURISTICS) {
      if (h.test(lastSeg)) return h.type;
    }
  }
  return null;
}

/**
 * How strongly a folder matches a standard type — LOWER is stronger, `null`
 * when it isn't that type at all. Mirrors core's folderTypeMatchStrength:
 * SPECIAL-USE (0) beats a known provider path (1 + its preference index) beats
 * a name that merely looks the part. A provider exposing two mailboxes for one
 * role (Sarv lists both `Sent` and an alias `Sent Mail`) then resolves to the
 * real one instead of to whichever the server listed first.
 */
export function folderTypeMatchStrength(folder: ClassifiableFolder, type: StandardFolderType): number | null {
  if (classifyFolder(folder) !== type) return null;
  if (folder.specialUse && SPECIAL_USE_TO_TYPE[folder.specialUse] === type) return 0;
  const knownPaths = STANDARD_FOLDER_MAP[type] ?? [];
  const knownIndex = knownPaths.indexOf(folder.path);
  return knownIndex >= 0 ? 1 + knownIndex : 1 + knownPaths.length;
}

const localRowCount = (folder: ClassifiableFolder): number =>
  folder.ownedCount ?? folder.totalCount ?? 0;

/**
 * Mirrors core: a folder is FULL when it holds essentially everything the
 * server says that mailbox contains, and two names that are EACH full are two
 * different mailboxes whatever the server reports. One store is filed under
 * one name — dedup keeps a single row and tags the other name — so of two names
 * for one mailbox exactly one is full and the other starved.
 */
const POPULATED_FRACTION = 0.9;

const isFullyPopulated = (folder: ClassifiableFolder): boolean =>
  !!folder.serverMessageCount &&
  localRowCount(folder) >= folder.serverMessageCount * POPULATED_FRACTION;

const bothHoldTheirOwnMail = (a: ClassifiableFolder, b: ClassifiableFolder): boolean =>
  isFullyPopulated(a) && isFullyPopulated(b);

/**
 * Two names for one store are SELECTed at different moments, so their stored
 * EXISTS are snapshots that rarely match to the message (the live account:
 * 1,713 and 1,718). Allow the drift a genuinely distinct pair could not fit in.
 */
const SERVER_COUNT_SLACK_ROWS = 32;
const SERVER_COUNT_SLACK_FRACTION = 0.02;

function serverCountsAgree(a: ClassifiableFolder, b: ClassifiableFolder): boolean {
  if (a.serverMessageCount == null || b.serverMessageCount == null) return false;
  const larger = Math.max(a.serverMessageCount, b.serverMessageCount);
  const slack = Math.max(SERVER_COUNT_SLACK_ROWS, larger * SERVER_COUNT_SLACK_FRACTION);
  return Math.abs(a.serverMessageCount - b.serverMessageCount) <= slack;
}

/**
 * Are these two folder records the same physical mailbox under two names?
 * Mirrors core's isSamePhysicalMailbox: UIDVALIDITY identifies a mailbox and
 * two names for one store report the same EXISTS. Both come from a SELECT, so
 * this is `false` until each has synced once — unsure means "different
 * mailboxes", and different mailboxes are never merged.
 */
export function isSamePhysicalMailbox(a: ClassifiableFolder, b: ClassifiableFolder): boolean {
  if (bothHoldTheirOwnMail(a, b)) return false;
  if (!a.uidValidity || !b.uidValidity) return false;
  if (a.uidValidity !== b.uidValidity) return false;
  return serverCountsAgree(a, b);
}

/**
 * The weaker question: do these two LOOK like one mailbox? Same message count
 * on the server, and no UIDVALIDITY saying otherwise. It decides only which of
 * two folders to SHOW, so it may be satisfied by a server that never reports
 * UIDVALIDITY; core's isSamePhysicalMailbox stays strict because it governs
 * dropping a mailbox from sync.
 */
function looksLikeSameMailbox(a: ClassifiableFolder, b: ClassifiableFolder): boolean {
  // Both names filled to their own server count settles it first.
  if (bothHoldTheirOwnMail(a, b)) return false;
  // Equal UIDVALIDITY is the server saying both names address the same UID
  // space, and while one of the two has stopped being synced it is the ONLY
  // evidence that stays current — a mailbox nobody selects never refreshes its
  // message count. Demanding the counts agree as well deadlocks precisely the
  // case this rule exists for: the empty name wins the role, so it is the only
  // one the app syncs, so the name holding the mail keeps a frozen count, so
  // the two are never recognised as one, so the empty name keeps winning.
  // Counts remain the fallback for servers that report no UIDVALIDITY.
  if (a.uidValidity && b.uidValidity) return a.uidValidity === b.uidValidity;
  if (!a.serverMessageCount || !b.serverMessageCount) return false;
  return a.serverMessageCount === b.serverMessageCount;
}

/**
 * Best match for a standard type; equally-strong candidates keep list order.
 *
 * Except among names the server proves are ONE mailbox, where the folder
 * holding the local mail wins however weakly it matches. Mail is filed under
 * the name it was first synced from and is never inserted twice, so the other
 * name stays empty forever — showing it hands the user an empty folder under a
 * server-sized count. Mirrors core's findFolderByType; the two must agree, or
 * the sidebar lists a folder the sync engine isn't filling.
 */
export function findFolderByType<F extends ClassifiableFolder>(folders: F[], type: StandardFolderType): F | null {
  let best: F | null = null;
  let bestStrength = Number.POSITIVE_INFINITY;
  for (const folder of folders) {
    const strength = folderTypeMatchStrength(folder, type);
    if (strength !== null && strength < bestStrength) {
      best = folder;
      bestStrength = strength;
    }
  }
  if (!best) return null;

  let winner = best;
  for (const folder of folders) {
    if (folder === best) continue;
    if (folderTypeMatchStrength(folder, type) === null) continue;
    if (!looksLikeSameMailbox(folder, best)) continue;
    if (localRowCount(folder) > localRowCount(winner)) winner = folder;
  }
  return winner;
}

export const isInboxFolder   = (f: ClassifiableFolder) => classifyFolder(f) === 'inbox';
export const isSentFolder    = (f: ClassifiableFolder) => classifyFolder(f) === 'sent';
export const isDraftsFolder  = (f: ClassifiableFolder) => classifyFolder(f) === 'drafts';
export const isTrashFolder   = (f: ClassifiableFolder) => classifyFolder(f) === 'trash';
export const isSpamFolder    = (f: ClassifiableFolder) => classifyFolder(f) === 'spam';
export const isArchiveFolder = (f: ClassifiableFolder) => classifyFolder(f) === 'archive';
export const isStarredFolder = (f: ClassifiableFolder) => classifyFolder(f) === 'starred';

/**
 * Canonical sidebar labels for the standard folder roles, so a mailbox shows
 * under its role's name rather than whatever the server calls it: "Sent" for
 * Gmail's "[Gmail]/Sent Mail", and "Inbox" for the inbox — IMAP reserves the
 * literal name `INBOX` (RFC 3501 §5.1), so every server returns it in caps and
 * the raw name shouted in a list of normally-cased folders.
 */
const STANDARD_FOLDER_LABELS: Partial<Record<StandardFolderType, string>> = {
  inbox: 'Inbox', sent: 'Sent', drafts: 'Drafts', archive: 'Archive', spam: 'Spam', trash: 'Trash',
};

/** A folder's name or path without what some servers put before every folder: "INBOX." or "INBOX/", and Gmail's "[Gmail]/". */
const withoutServerPrefix = (name: string): string => name.replace(/^(inbox[./]|\[(gmail|google mail)\]\/)(?=.)/i, '');

/**
 * What to show the user for a folder: its role's canonical label when it has
 * one, otherwise the server's own name minus the server's prefix. Among
 * the folders of its account, a second one of a role ("Archives" beside
 * "Archive") goes by its own name, as in the sidebar.
 */
export function folderDisplayName(folder: ClassifiableFolder & { name: string }, among: readonly ClassifiableFolder[] = []): string {
  const type = classifyFolder(folder);
  const isListed = among.some((other) => other.path === folder.path);
  const holder = isListed ? sidebarSystemFolders(among).find((system) => classifyFolder(system) === type) : undefined;
  const label = type && (!holder || holder.path === folder.path) ? STANDARD_FOLDER_LABELS[type] : undefined;
  return label || withoutServerPrefix(folder.name);
}

/**
 * Every folder's name in a list that shows them all: what the sidebar calls a
 * folder with a role, and for the user's own the way to it (two of them can both
 * be named "2026"), without the prefix some servers put before every folder.
 * Two folders never show the same name: then each shows its whole path.
 */
export function folderPathNames<F extends ClassifiableFolder & { id: string; name: string }>(folders: readonly F[]): Map<string, string> {
  const roles = new Set<F>(sidebarSystemFolders(folders));
  const names = folders.map((folder) => roles.has(folder) || folder.path.toLowerCase() === 'inbox'
    ? folderDisplayName(folder) : withoutServerPrefix(folder.path || folder.name));
  const times = new Map<string, number>();
  for (const name of names) times.set(name, (times.get(name) ?? 0) + 1);
  return new Map(folders.map((folder, i) => [folder.id, times.get(names[i]) === 1 ? names[i] : folder.path || folder.name]));
}

/**
 * Gmail's own copies of mail that is listed elsewhere: they are synced, but not
 * shown in the sidebar. Whole paths, never a name on its own: "Archive" and
 * "Important" are ordinary folders on every other server, and hiding them left
 * no way to the mail in them but a search.
 */
export const HIDDEN_PROVIDER_FOLDERS: string[] = [
  '[Gmail]/All Mail',
  '[Gmail]/Important',
  '[Gmail]/Starred',
];

/**
 * Our own AI-category labels are mirrored to the server under the "Sarv Inbox"
 * parent (SARV_LABEL_PARENT in core — kept as a browser-safe local copy here,
 * like the rest of this config). They're surfaced at the TOP of the app as AI
 * categories, so we hide the mirrored server folders from the sidebar's FOLDERS
 * list — only the user's real folders and user-created labels belong there.
 * Matches the parent itself and anything nested under it (any delimiter), also
 * on a server that puts "INBOX." before every folder.
 */
export const AI_LABEL_PARENT = 'Sarv Inbox';
export function isAiLabelFolder(path: string): boolean {
  const name = withoutServerPrefix(path);
  return name === AI_LABEL_PARENT || /^Sarv Inbox[\\/.]/.test(name);
}

/**
 * Our own AI categories when the SERVER hands them back as bare-named folders.
 *
 * On our own host (sarv.com) the webmail team creates the category mailboxes
 * themselves, under their plain display names — "Promotions", "Needs Response" —
 * with no `Sarv Inbox` parent, so `isAiLabelFolder` above never sees them.
 * (core's `resolveLabelStrategy`: sarv.com gets the keyword strategy, every
 * other host gets the `Sarv Inbox/` prefix.) The app already shows those
 * categories as pills in the top bar, so the same folder in the sidebar is the
 * same thing listed twice.
 *
 * Two deliberate limits, both of which protect the user's own mail:
 * - **sarv.com accounts only.** On Gmail/Fastmail/anywhere else a mailbox
 *   called "Promotions" is the USER'S folder and must stay visible.
 * - **System categories only.** A user-created category named after one of
 *   their own folders must never make that folder disappear.
 *
 * `isSarvHost` (core `imap/label-strategy.ts`) and `categoryNameSlug` /
 * `matchKnownCategory` (core `utils/gmail-labels.ts`) are the source of truth;
 * these are browser-safe copies because the renderer bundle may import only
 * TYPES from `@sarvinbox/core`. `test/unit/src/config/folder-mapping.test.ts`
 * pins the copies against the originals so they cannot drift silently.
 */
export function isSarvHost(host: string | null | undefined): boolean {
  return /(^|\.)sarv\.com$/i.test(String(host ?? '').trim().toLowerCase());
}

/** Slug form of a category display name — mirrors core's `categoryNameSlug`. */
export function categoryNameSlug(name: string): string {
  return String(name ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/** A category as the sidebar knows it — mirrors core's `KnownCategory`. */
export interface KnownCategoryRef {
  slug: string;
  name?: string;
}

/**
 * Top-level mailbox, or one directly under the INBOX namespace root that some
 * IMAP servers put every folder beneath (`INBOX.Promotions`). A NESTED folder
 * such as "Work/Promotions" is the user's own and is deliberately not matched —
 * we never created it, and hiding it would lose access to its mail.
 */
const BARE_FOLDER_NAME = /^(?:INBOX[\\/.])?([^\\/.]+)$/i;

/**
 * The categories whose bare-named server folders this ACCOUNT should hide —
 * the whole rule in one pure step, so the Sidebar effect holds no policy.
 *
 * Empty for every host but our own, and empty for anything the user created:
 * only `isSystem` definitions can hide a folder. An empty or unreadable
 * definition list also lands here as `[]`, which hides nothing — the safe
 * reading when we cannot tell a missing list from an empty one.
 */
export function hideableSystemCategories(
  host: string | null | undefined,
  definitions: readonly { slug: string; name?: string; isSystem?: boolean }[] | null | undefined,
): KnownCategoryRef[] {
  if (!isSarvHost(host) || !definitions?.length) return [];
  return definitions
    .filter((d) => d?.isSystem && d.slug)
    .map((d) => ({ slug: d.slug, name: d.name }));
}

/**
 * Is this server folder one of OUR system categories, listed under its bare
 * name? Callers must gate on `isSarvHost` first — see the note above.
 */
export function isSystemCategoryFolder(
  path: string,
  systemCategories: readonly KnownCategoryRef[],
): boolean {
  if (!systemCategories?.length) return false;
  const leaf = BARE_FOLDER_NAME.exec(String(path ?? '').trim())?.[1];
  if (!leaf) return false;
  const target = categoryNameSlug(leaf);
  if (!target) return false;
  return systemCategories.some(
    (c) => (c.name && categoryNameSlug(c.name) === target) || categoryNameSlug(c.slug) === target,
  );
}

/**
 * Virtual folder definitions
 * These are computed locally, not from IMAP
 */
export interface VirtualFolder {
  id: string;
  name: string;
  icon: string;
  type: 'all' | 'important' | 'starred' | 'unread' | 'ai-category';
  query?: {
    aiCategory?: string;
    tags?: string[];
    isUnread?: boolean;
  };
  priority: number;
}

export const VIRTUAL_FOLDERS: VirtualFolder[] = [
  {
    id: 'virtual-all',
    name: 'All Email',
    icon: 'mail',
    type: 'all',
    priority: 1,
  },
  {
    id: 'virtual-important',
    name: 'Important',
    icon: 'alert-circle',
    type: 'important',
    query: {
      aiCategory: 'is_important',
    },
    priority: 2,
  },
  {
    id: 'virtual-starred',
    name: 'Starred',
    icon: 'star',
    type: 'starred',
    query: {
      tags: ['starred'],
    },
    priority: 3,
  },
];

/** Gmail's namespace for its own mailboxes; "[Google Mail]" in some countries. */
const isGmailOwnPath = (path: string): boolean =>
  ['[gmail]/', '[google mail]/'].some((prefix) => path.toLowerCase().startsWith(prefix));

/**
 * Is this one of the provider's own copies of mail listed elsewhere (Gmail's All
 * Mail, Important and Starred under any language, or a server's \\All and
 * \\Important)? A folder the user made is never one, whatever its name.
 */
export function shouldHideFolder(folder: ClassifiableFolder): boolean {
  const flag = (folder.specialUse ?? '').toLowerCase();
  if (flag === '\\all' || flag === '\\important') return true;
  if (flag === '\\flagged' && isGmailOwnPath(folder.path)) return true;
  return HIDDEN_PROVIDER_FOLDERS.some((hidden) => hidden.toLowerCase() === folder.path.toLowerCase());
}

/** The roles the sidebar lists under System, in order. */
const SYSTEM_FOLDER_ORDER = ['sent', 'drafts', 'archive', 'spam', 'trash'] as const;

/**
 * The folder of each system role, one per role: a provider can show two
 * mailboxes for the same one (Gmail's "[Gmail]/Sent Mail" and a stray "Sent"),
 * and findFolderByType prefers the one the server flagged.
 */
export function sidebarSystemFolders<F extends ClassifiableFolder>(folders: readonly F[]): F[] {
  const visible = folders.filter((folder) => !shouldHideFolder(folder));
  // Gmail archives into All Mail: a label its user named "Archive" is not it.
  const archivesElsewhere = folders.some((folder) => shouldHideFolder(folder) && classifyFolder(folder) === 'archive');
  return SYSTEM_FOLDER_ORDER.flatMap((type) => {
    const folder = findFolderByType(visible, type);
    return folder && !(type === 'archive' && archivesElsewhere && !folder.specialUse) ? [folder] : [];
  });
}

/**
 * Is this folder a second name for a system folder the sidebar lists already?
 * Only then is it left out. A folder inside one of the user's own
 * ("Projects/Archive"), and one that provably holds other mail than the listed
 * one, must stay in reach.
 */
export function repeatsSystemFolder(folder: ClassifiableFolder, systemFolders: readonly ClassifiableFolder[]): boolean {
  const type = classifyFolder(folder);
  const listed = systemFolders.find((system) => classifyFolder(system) === type);
  if (!listed || !type) return false;
  const own = isGmailOwnPath(folder.path) || folder.path.toLowerCase().startsWith('inbox/');
  if (folder.path.split('/').length > (own ? 2 : 1)) return false;
  if (isGmailOwnPath(listed.path)) return true;
  // Two UIDVALIDITY values are the server's word that these are two mailboxes.
  // It is known from their first sync, long before both are downloaded.
  if (folder.uidValidity && listed.uidValidity && folder.uidValidity !== listed.uidValidity) return false;
  return !bothHoldTheirOwnMail(folder, listed);
}
