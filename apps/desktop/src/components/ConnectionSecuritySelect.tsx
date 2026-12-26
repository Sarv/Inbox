import {
  PLAINTEXT_NOT_ALLOWED_MESSAGE,
  plaintextAllowedFor,
  type ConnectionSecurity,
} from '@sarvinbox/core/connection-security';

import { defaultPort, portForSecurity } from '../config/email-providers';

/**
 * Whether the form may offer None for the server the user typed: only a server
 * on this computer (a local bridge on 127.0.0.1), the same rule both mail
 * clients enforce before they connect (`plaintextAllowedFor`, CASA 4.1.2).
 */
export function noneOfferedFor(host: string): boolean {
  return plaintextAllowedFor(host.trim());
}

/** The None option's label: what it is for, when it cannot be chosen. */
export function noneOptionLabel(host: string, short = false): string {
  if (noneOfferedFor(host)) return short ? 'None' : 'None (not recommended)';
  return short ? 'None (this computer only)' : 'None (only for a server on this computer)';
}

/**
 * Said under a security picker whose value is None while the server is not
 * this computer (a saved account from before 1.5.3, or a host the user just
 * changed): the same words the connect refusal uses, so the form says what
 * main will. Nothing otherwise.
 */
export function RemotePlaintextHint({ host, security }: { host: string; security: ConnectionSecurity }) {
  if (security !== 'none' || noneOfferedFor(host)) return null;
  return (
    <p role="alert" className="mt-1 text-xs text-destructive">
      {PLAINTEXT_NOT_ALLOWED_MESSAGE}
    </p>
  );
}

/**
 * The "Connection security" picker for an account's incoming (IMAP) or sending
 * (SMTP) server — one control so every account form offers the same three
 * choices with the same meaning (CASA M-5, see resolveConnectionSecurity):
 * STARTTLS REQUIRES encryption; only None lets the session continue without it,
 * and it says so. None can be chosen only for a server on this computer
 * (`host`, see noneOfferedFor): for any other it stays in the list, disabled,
 * saying what it is for, and a saved None says why it will not connect.
 */
export function ConnectionSecuritySelect({
  server,
  host,
  port,
  value,
  onChange,
  className,
  disabled,
}: {
  server: 'imap' | 'smtp';
  /** The server address as typed in the form: decides whether None may be chosen. */
  host: string;
  /** The port as typed in the form: kept when it is the user's own (portForSecurity). */
  port: string;
  value: ConnectionSecurity;
  /** Called with the new security and the port to show with it. */
  onChange: (security: ConnectionSecurity, port: string) => void;
  className?: string;
  disabled?: boolean;
}) {
  const label = server === 'imap' ? 'Incoming connection security' : 'Sending connection security';
  const noneOffered = noneOfferedFor(host);
  return (
    <div>
      <label className="block text-sm font-medium mb-1">Connection security</label>
      <select
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const security = event.target.value as ConnectionSecurity;
          onChange(security, portForSecurity(server, port, value, security));
        }}
        className={className}
      >
        <option value="ssl">SSL/TLS (port {defaultPort(server, 'ssl')})</option>
        <option value="starttls">STARTTLS (port {defaultPort(server, 'starttls')})</option>
        <option value="none" disabled={!noneOffered}>{noneOptionLabel(host)}</option>
      </select>
      {value === 'none' && noneOffered && (
        <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
          Your password and mail are sent unencrypted unless the server offers encryption. This is allowed only for a
          mail server on this computer, such as a local bridge, where nothing crosses a network.
        </p>
      )}
      <RemotePlaintextHint host={host} security={value} />
    </div>
  );
}
