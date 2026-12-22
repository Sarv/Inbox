/**
 * The text of an error box main shows a person (CASA 6.2.1: no developer
 * detail in production). In a release (`isReleaseBundle()`), always the fixed
 * plain text the caller wrote, never an error's own message: that can quote a
 * file path (and the user's name with it), a server's reply or the system's
 * reason. In a dev build, the error's message, which is what a developer
 * needs, or the fixed text when there is none. Log `errorDiagnostic(error)`
 * beside the box, never the message.
 */
export function errorBoxText(error: unknown, options: { releaseBundle: boolean; fixed: string }): string {
  if (options.releaseBundle) return options.fixed;
  return error instanceof Error && error.message ? error.message : options.fixed;
}
