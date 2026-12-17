/**
 * What a capability call hands its provider, and the permission an extension
 * must hold to be handed it.
 *
 * `extensions:invoke` calls whichever active extension declares a capability,
 * with the arguments the app passes — for `thread.summarize`, every message of
 * the thread: subjects, addresses and bodies. Declaring a capability is not a
 * grant: an extension the user never allowed to read mail must not receive mail
 * because its manifest says it can summarise. So each capability names the
 * permission its arguments need, and a provider that does not hold every one of
 * them is skipped (`ExtensionHost.findCapabilityProvider`), leaving the call to
 * the next provider that does, or to the app's own fallback.
 *
 * The permissions are the ones the extension's own API calls are checked
 * against, so a capability can never deliver more than `context.mail` would.
 *
 * A capability not listed here may carry anything the app holds, so it is
 * treated as carrying mail. Adding a capability the app calls means adding its
 * row here; one that carries nothing protected is listed with no permission.
 */

import type { ExtensionPermission } from './types';

/** Read-only, and a Map so no id can reach `Object.prototype`. */
const CAPABILITY_ARGUMENT_PERMISSIONS: ReadonlyMap<string, readonly ExtensionPermission[]> = new Map<
  string,
  readonly ExtensionPermission[]
>([
  // The thread's messages: subject, sender and recipient addresses, body.
  ['thread.summarize', ['email:read']],
  // One message, the same fields.
  ['email.summarize', ['email:read']],
  // Whole email records and the user's own address.
  ['email.categorize', ['email:read']],
  // Attachments chosen for scanning: the scanner permission, as the scan
  // service itself requires (security:scan-attachments, never email:read).
  ['attachment.scan', ['security:scan-attachments']],
]);

/** What an unlisted capability is taken to carry: mail. */
const UNLISTED_CAPABILITY_PERMISSIONS: readonly ExtensionPermission[] = ['email:read'];

/** The permissions a provider must hold to be handed this capability's arguments. */
export function capabilityArgumentPermissions(capability: string): readonly ExtensionPermission[] {
  return CAPABILITY_ARGUMENT_PERMISSIONS.get(capability) ?? UNLISTED_CAPABILITY_PERMISSIONS;
}
