/** Pure: what Settings → Accounts says about an account's two connections. */
import { getConnectionBarStatus } from '../connection-status';

type StatusTone = 'good' | 'busy' | 'bad' | 'unknown';

export interface AccountStatus {
  label: string;
  tone: StatusTone;
}

export const STATUS_TEXT: Record<StatusTone, string> = {
  good: 'text-green-500',
  busy: 'text-yellow-600 dark:text-yellow-400',
  bad: 'text-destructive',
  unknown: 'text-muted-foreground',
};

/** The card's own colours: green only while it is known to work. */
export const STATUS_CARD: Record<StatusTone, { card: string; circle: string; icon: string }> = {
  good: { card: 'bg-green-500/10 border-green-500/20', circle: 'bg-green-500/20', icon: 'text-green-500' },
  busy: { card: 'bg-yellow-500/10 border-yellow-500/20', circle: 'bg-yellow-500/20', icon: 'text-yellow-600 dark:text-yellow-400' },
  bad: { card: 'bg-destructive/10 border-destructive/20', circle: 'bg-destructive/20', icon: 'text-destructive' },
  unknown: { card: 'bg-muted/40 border-border', circle: 'bg-muted', icon: 'text-muted-foreground' },
};

/** The account shown is not the open one: the switch to it is under way, or main refused it. */
const notOpen = (opening: boolean): AccountStatus =>
  (opening ? { label: 'Opening…', tone: 'unknown' } : { label: 'This account could not be opened', tone: 'bad' });

interface ReceivingState {
  /** The account shown is the one that is open. */
  active: boolean;
  /** The switch to it has not ended. */
  opening: boolean;
  connected: boolean;
  connectionStatus: string;
  syncTrouble: boolean;
  /** Its sign-in ended, or its server refused it, in the words the account list uses. */
  refusal: string | null;
}

/** Receiving, in the same words as the status bar under the folder list. */
export function receivingStatus({ active, opening, connected, connectionStatus, syncTrouble, refusal }: ReceivingState): AccountStatus {
  if (refusal) return { label: refusal, tone: 'bad' };
  if (!active) return notOpen(opening);
  // `connected` stays true for as long as a drop may still be a blip; the status
  // bar has said "Reconnecting…" by then, and this page says the same.
  const status = connectionStatus === 'connected' && !connected ? 'disconnected' : connectionStatus;
  const { label } = getConnectionBarStatus(status, false, false, null, syncTrouble);
  return { label, tone: status === 'disconnected' ? 'bad' : status === 'connected' && !syncTrouble ? 'good' : 'busy' };
}

interface SendingState {
  active: boolean;
  opening: boolean;
  /** A check is running. */
  checking: boolean;
  /** The outgoing server accepted this account since it was opened. */
  connected: boolean;
  /** Why the last check failed, if it did. */
  error: string | null;
}

/** Sending, which says nothing about receiving, and the other way round. */
export function sendingStatus({ active, opening, checking, connected, error }: SendingState): AccountStatus {
  if (!active) return notOpen(opening);
  if (checking) return { label: 'Checking…', tone: 'busy' };
  if (connected) return { label: 'Connected', tone: 'good' };
  return error ? { label: 'Cannot send', tone: 'bad' } : { label: 'Not checked yet', tone: 'unknown' };
}
