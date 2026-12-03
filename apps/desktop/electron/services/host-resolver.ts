/**
 * How Chromium (the window, `net.fetch`, the updater) turns a host name into an
 * address: through the operating system's resolver, never by sending DNS
 * packets itself.
 *
 * On macOS Electron enables Chromium's built-in resolver by default. It reads
 * the system's DNS servers and queries them directly over UDP. On a network
 * whose DNS server is a local address (an office router such as 10.x or
 * 192.168.x), that is "local network" traffic, so macOS 15 and later stop the
 * app with "Allow … to find devices on local networks?" — attributed to the
 * network-service helper process, which is why it named "Electron" (see
 * build/mac-helper-names.js). Declining it can break name lookups.
 *
 * Going through the system resolver (getaddrinfo, answered by mDNSResponder)
 * needs no such permission and honours the same DNS settings, VPN and
 * per-domain resolvers. Windows and Linux already default to it, so this
 * changes nothing there; it is set on every platform so the behaviour is one
 * fact, not three.
 */
import { errorDiagnostic } from '@sarvinbox/core';

type HostResolverApp = { configureHostResolver(options: { enableBuiltInResolver?: boolean }): void };
type WarnLogger = { warn(message: string, ...details: unknown[]): void };

/** The options passed to `app.configureHostResolver`. */
export const SYSTEM_HOST_RESOLVER = Object.freeze({ enableBuiltInResolver: false });

/**
 * Switch Chromium to the system resolver. Must run after `ready` (Electron
 * refuses it earlier) and before the first request. Never throws: if Electron
 * refuses, the app still works, with the built-in resolver, and the log says so.
 * Returns whether the setting took.
 */
export function useSystemHostResolver(app: HostResolverApp, log: WarnLogger): boolean {
  try {
    app.configureHostResolver({ ...SYSTEM_HOST_RESOLVER });
    return true;
  } catch (error) {
    log.warn('[Main] could not switch Chromium to the system DNS resolver', errorDiagnostic(error));
    return false;
  }
}
