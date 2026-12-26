/** A modal alert owns keyboard input even when focus is still in the background. */
export function isModalAlertOpen(): boolean {
  return document.querySelector('[role="alertdialog"][aria-modal="true"]') !== null;
}

/** A question lies over everything else (`ConfirmDialogView`): the keys are its own, and nothing under it closes. */
export function isConfirmDialogOpen(): boolean {
  return document.querySelector('[data-confirm-dialog]') !== null;
}
