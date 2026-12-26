/** The event App shows its Mail screen on. `detail.then` runs once Mail is on screen. */
export const OPEN_MAIL_EVENT = 'sarvinbox:open-mail';

/** What puts the user's own account back on screen; undefined when it is there. */
type ReturnHome = () => Promise<unknown> | undefined;
let returnHome: ReturnHome | null = null;

/**
 * For a screen that opens another account only to show it (Settings, Accounts):
 * how it puts the user's own one back. Doing that only while the screen closes
 * is too late: switching the account closes the message, or leaves the account,
 * that the user is on the way to. Returns what takes the registration back.
 */
export function returnHomeBeforeMail(back: ReturnHome): () => void {
  returnHome = back;
  return () => { if (returnHome === back) returnHome = null; };
}

/**
 * Show the Mail screen, then run `then`.
 *
 * App asks first when text in Settings is not saved yet, so what comes next (a
 * message to select, an account to switch to) must wait for the answer: with
 * "Cancel" the user stays where they are and `then` never runs. Where no App
 * takes the event over (`preventDefault`), there is no screen to leave and
 * `then` runs at once. In both cases after the user's own account is back on
 * screen (see {@link returnHomeBeforeMail}).
 */
export function openMailScreen(then?: () => void): void {
  const next = then && (() => {
    const back = returnHome?.();
    if (back) void back.catch(() => { /* go on: the click is not swallowed */ }).then(() => then());
    else then();
  });
  const event = new CustomEvent(OPEN_MAIL_EVENT, { cancelable: true, detail: { then: next } });
  if (document.dispatchEvent(event)) next?.();
}
