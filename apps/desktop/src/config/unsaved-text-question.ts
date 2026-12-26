/**
 * The one question before typed text that was not saved is thrown away. The window
 * asks it when a settings screen is left, main when the window or the app closes.
 */
export const UNSAVED_TEXT_QUESTION = {
  title: 'Discard changes?',
  message: 'Your changes have not been saved. Discard changes?',
  discard: 'Discard',
  stay: 'Cancel',
} as const;
