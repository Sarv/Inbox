import { create } from 'zustand';

/**
 * What the app has to say about messages being written: shown by
 * UnsentDraftRestore, told from anywhere (the autosave, the journal).
 */
interface UnsentMessagesState {
  /** One sentence for the user, or null. */
  notice: string | null;
  /** Grows when the journal may hold a message no composer shows any more. */
  changed: number;
  /** The card with unsent messages is up, or was answered with Restore: other questions of the start wait. */
  onOffer: boolean;
  dismissNotice: () => void;
}

export const useUnsentMessages = create<UnsentMessagesState>((set) => ({
  notice: null,
  changed: 0,
  onOffer: false,
  dismissNotice: () => set({ notice: null }),
}));

export const tellAboutUnsent = (notice: string): void => useUnsentMessages.setState({ notice });

/** This message is not in the journal: until that works, only a saved draft keeps it. */
export const tellNotKept = (reason?: string): void =>
  tellAboutUnsent(`${reason ?? 'Your message is not being kept on this computer while you write.'} Save it as a draft before you close the app.`);

/** A closed composer's draft could not be saved: offer the message back right away. */
export const offerUnsentAgain = (): void => useUnsentMessages.setState((state) => ({ changed: state.changed + 1 }));
