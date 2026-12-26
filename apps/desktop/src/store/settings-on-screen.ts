import type { ConnectionSlice } from './types';

/** The mail server settings of the account on screen; from its own row when the window has lost the current ones. */
export const settingsOnScreen = (state: Pick<ConnectionSlice, 'imapConfig' | 'accounts' | 'activeAccountId'>): ConnectionSlice['imapConfig'] =>
  state.imapConfig ?? state.accounts.find((account) => account.id === state.activeAccountId)?.imapConfig ?? null;
