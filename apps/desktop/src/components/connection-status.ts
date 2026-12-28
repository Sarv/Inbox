// Pure, dependency-free helpers for how connection/sync health is surfaced to
// the user (sidebar dot + the sync-trouble banner). Kept out of the React/store
// modules so the priority rules are unit-testable without a DOM render or the
// whole store graph. No imports on purpose.

/** `detail` says the whole of a label that was cut short to fit under the folder list. */
export type ConnectionBarStatus = { dotClass: string; label: string; detail?: string; pulse: boolean };

/** The sync half of the bar's status snapshot. */
export type SyncBarStatus = {
  foldersCompleted: number;
  foldersTotal: number;
  percentComplete: number;
  messagesProcessed?: number;
};

/**
 * What the bar says while a sync runs.
 *
 * Leads with the count of messages stored SO FAR, then the folder pair, bare: with
 * "folders" behind it the sidebar cut it off from 1,000 emails on. That count is the point: the percentage
 * beside it is folder-set relative and can sit on one number for minutes while a
 * single big mailbox streams in (and it is already drawn, as the progress fill
 * along the bottom edge of the bar), so on a first sync the bar could read "5/6
 * folders (22%)" unchanged for long enough that the user concludes the download
 * has stalled. The message count only ever climbs, which is the proof that mail
 * is still arriving.
 */
const syncingLabel = (status: SyncBarStatus): Pick<ConnectionBarStatus, 'label' | 'detail'> => {
  const folders = `${status.foldersCompleted}/${status.foldersTotal}`;
  const messages = status.messagesProcessed ?? 0;
  if (messages > 0) {
    const emails = `${messages.toLocaleString()} emails`;
    return { label: `${emails} · ${folders}`, detail: `${emails} downloaded, ${status.foldersCompleted} of ${status.foldersTotal} folders done` };
  }
  // Nothing stored yet (so percentComplete is 0 too): the folder pair alone.
  return { label: status.percentComplete > 0 ? `${folders} folders (${status.percentComplete}%)` : `${folders} folders` };
};

/** Whether a connection status means there is no connection and none is being made right now. */
export const isNotConnected = (connectionStatus: string): boolean =>
  connectionStatus === 'disconnected' || connectionStatus === 'waiting';

/**
 * How an account's own window words its connection: the same words the status
 * bar uses for it, so the two never disagree.
 */
export const connectionStatusText = (connectionStatus: string): string => {
  if (connectionStatus === 'reconnecting') return 'Reconnecting…';
  if (connectionStatus === 'waiting') return 'Waiting for the network';
  return connectionStatus === 'disconnected' ? 'Disconnected' : 'Connected';
};

/** What to do about a change that failed for a reason nobody named: the connection is blamed only when there is none. */
export const tryAgainText = (connectionStatus: string): string =>
  (isNotConnected(connectionStatus) ? 'Check your connection and try again.' : 'Try again.');

/**
 * The sidebar connection dot. Seven cases, in PRIORITY order:
 *   reconnecting → syncing → sign-in refused → waiting for the network →
 *   disconnected → sync-trouble → connected.
 * A sync that was under way when the connection went is not progress: "1/1
 * folders" with a turning arrow stood over a dead connection for two minutes.
 * A refused sign-in (`signInRefusal`, its words from signInRefusalLabel) says
 * what is wrong instead of "Disconnected", which reads as the server's fault.
 * "Live" is the healthy steady state (IMAP IDLE push active); a plain "Connected"
 * is connected-but-not-yet-listening. "Sync issue" (amber) is the crucial
 * connected-but-mail-not-flowing state — the socket is up but sync keeps failing,
 * so the user is told rather than shown a reassuring green "Live" while nothing
 * arrives.
 */
export const getConnectionBarStatus = (
  connectionStatus: string,
  isSyncing: boolean,
  idleActive: boolean,
  syncStatus: SyncBarStatus | null,
  syncTrouble: boolean,
  signInRefusal?: string | null,
): ConnectionBarStatus => {
  if (connectionStatus === 'reconnecting') {
    return { dotClass: 'bg-yellow-500', label: connectionStatusText(connectionStatus), pulse: true };
  }
  if (isSyncing) {
    return { dotClass: 'bg-orange-500', ...(syncStatus ? syncingLabel(syncStatus) : { label: 'Syncing…' }), pulse: true };
  }
  if (isNotConnected(connectionStatus) && signInRefusal) {
    return { dotClass: 'bg-red-500', label: signInRefusal, pulse: false };
  }
  if (connectionStatus === 'waiting') {
    return { dotClass: 'bg-amber-500', label: connectionStatusText(connectionStatus), pulse: true };
  }
  if (connectionStatus === 'disconnected') {
    return { dotClass: 'bg-red-500', label: connectionStatusText(connectionStatus), pulse: false };
  }
  // Connected socket, but sync is failing — surface it rather than showing "Live".
  if (syncTrouble) {
    return { dotClass: 'bg-amber-500', label: 'Sync issue', pulse: true };
  }
  // connectionStatus === 'connected'
  return idleActive
    ? { dotClass: 'bg-green-500', label: 'Live', pulse: false }
    : { dotClass: 'bg-green-500', label: 'Connected', pulse: false };
};

/**
 * Visibility gate for the sync-trouble banner. Shows ONLY when the socket is
 * connected but sync is in trouble, re-auth isn't needed (that banner wins), and
 * the user hasn't dismissed it.
 */
export function shouldShowSyncTroubleBanner(args: {
  syncTrouble: boolean;
  connected: boolean;
  needsReauth: boolean;
  dismissed: boolean;
}): boolean {
  return args.syncTrouble && args.connected && !args.needsReauth && !args.dismissed;
}
