/**
 * The renderer's side of approved mail-server certificates (CASA 4.1.2). The
 * window never approves a certificate, and main never asks about one on its
 * own: only a connect the user just started from a form may ask, in main's own
 * dialog. The form says so with this, right before its connect.
 */

/**
 * Arm main's certificate question for the next connect of this account's
 * `kind` server (the user pressed Test / Reconnect / Verify / Connect).
 * Fire-and-forget: this message is sent before the connect's own, and main
 * handles one window's messages in order, so the arm is in place first. Main
 * rate-limits it; without it the connect just reports the refusal.
 */
export function allowCertificateReview(accountId: string | null | undefined, kind: 'imap' | 'smtp'): void {
  if (!accountId) return;
  try {
    void window.electronAPI?.certificates?.review(accountId, kind)?.catch(() => { /* best-effort */ });
  } catch {
    // An older main without the channel: the connect only reports the refusal.
  }
}

/** "AB:CD:…" in groups of eight pairs, so a long fingerprint wraps where people compare it. */
export function formatFingerprint(sha256: string): string[] {
  const pairs = sha256.split(':');
  const groups: string[] = [];
  for (let i = 0; i < pairs.length; i += 8) groups.push(pairs.slice(i, i + 8).join(':'));
  return groups;
}
