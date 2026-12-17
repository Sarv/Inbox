import { resolveConnectionSecurity, type SecurityResolvable } from '@sarvinbox/core/connection-security';
import { Loader2, Mail, X } from 'lucide-react';
import { useState } from 'react';

import { useEmailStore } from '../store/email-store';
import { accountMailboxChangeRefusal, connectAccountId, SERVER_FIXED_HINT } from '../store/helpers';
import { allowCertificateReview } from '../utils/certificate-review';

import { VaultPasswordField } from './VaultPasswordField';

// `onClose` makes this a dismissible, on-demand re-auth dialog (opened from the
// non-blocking ReauthBanner) rather than a full-screen gate. When omitted it
// behaves as before (no close affordance).
export function ConnectionDialog({ onClose }: { onClose?: () => void } = {}) {
  const { connect, imapConfig, accounts, activeAccountId } = useEmailStore();
  // Re-authenticating an existing account: it keeps its mailbox (user and
  // incoming server), and the connect runs as its id — an edited server used
  // to mint a second account while the open mailbox stayed on the first.
  const activeAccount = accounts.find((a) => a.id === activeAccountId);
  const activeEmail = activeAccount?.email;

  // Prefill from the failing account so the user only re-enters the password —
  // not the host/username (and never Gmail defaults for a Sarv account).
  // The account's own record when the live config is not loaded yet.
  const savedConfig = (imapConfig ?? activeAccount?.imapConfig ?? null) as
    (SecurityResolvable & { host?: string; port?: number; username?: string }) | null;
  const [host, setHost] = useState(savedConfig?.host || 'imap.gmail.com');
  const [port, setPort] = useState(String(savedConfig?.port || 993));
  const [username, setUsername] = useState(savedConfig?.username || activeEmail || '');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      // Remove all spaces from password (Google App Passwords have spaces for readability)
      const cleanPassword = password.replace(/\s+/g, '');

      // Keep the account's own connection security: a re-entered password is
      // not a reason to change it. This used to send `secure: true`, which
      // turned a STARTTLS or None account into implicit TLS on its old port
      // (and saved that), so it could not reconnect. The user asked to
      // reconnect: this connect may ask (in main) about an untrusted certificate.
      const security = resolveConnectionSecurity(savedConfig ?? {});
      const config = {
        host,
        port: parseInt(port),
        username,
        password: cleanPassword,
        security,
        secure: security === 'ssl',
      };
      const refusal = accountMailboxChangeRefusal(activeAccount, config);
      if (refusal) throw new Error(refusal);
      allowCertificateReview(activeAccount?.id ?? connectAccountId(accounts, username, host), 'imap');
      if (activeAccount) await connect(config, { accountId: activeAccount.id });
      else await connect(config);
      onClose?.(); // reconnected — close the on-demand dialog
    } catch (err) {
      setError((err as Error).message || 'Failed to connect');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-background/80 backdrop-blur-sm flex items-center justify-center z-50">
      <div className="bg-card border border-border rounded-lg shadow-lg w-full max-w-md p-6">
        <div className="flex items-center gap-3 mb-6">
          <div className="p-2 bg-primary/10 rounded-lg">
            <Mail className="h-6 w-6 text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-xl font-semibold">Reconnect account</h2>
            <p className="text-sm text-muted-foreground truncate">
              {activeEmail ? `Re-enter the password for ${activeEmail}` : 'Enter your email account details'}
            </p>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="p-1 rounded hover:bg-muted/60 text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Email / Username */}
          <div>
            <label className="block text-sm font-medium mb-1">
              Email / Username
            </label>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              readOnly={!!activeAccount}
              aria-label="Email / Username"
              placeholder="user@example.com"
              required
              className={`w-full px-3 py-2 border border-input rounded-md focus:outline-none ${activeAccount ? 'bg-muted/40 text-muted-foreground cursor-not-allowed' : 'bg-background focus:ring-2 focus:ring-ring'}`}
            />
          </div>

          {/* Password — vault-backed: masked, Touch-ID reveal, blank = keep current */}
          <VaultPasswordField
            accountId={activeAccountId}
            kind="imap"
            value={password}
            onChange={setPassword}
            firstTimeHint="For Gmail, use an App Password (not your regular password)."
          />

          {/* IMAP Server */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium mb-1">
                IMAP Server
              </label>
              <input
                type="text"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                readOnly={!!activeAccount}
                aria-label="IMAP Server"
                placeholder="imap.gmail.com"
                required
                className={`w-full px-3 py-2 border border-input rounded-md focus:outline-none ${activeAccount ? 'bg-muted/40 text-muted-foreground cursor-not-allowed' : 'bg-background focus:ring-2 focus:ring-ring'}`}
              />
              {activeAccount && <p className="mt-1 text-xs text-muted-foreground">{SERVER_FIXED_HINT}</p>}
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">
                Port
              </label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                placeholder="993"
                required
                className="w-full px-3 py-2 bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          </div>

          {/* Error */}
          {error && (
            <div className="p-3 bg-destructive/10 border border-destructive/20 rounded-md text-sm text-destructive">
              {error}
            </div>
          )}

          {/* Submit */}
          <button
            type="submit"
            disabled={loading}
            className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Connecting...
              </>
            ) : (
              'Connect'
            )}
          </button>

          {/* Help */}
          <div className="mt-4 p-3 bg-muted/50 rounded-md text-xs text-muted-foreground">
            <strong>Common IMAP Servers:</strong>
            <ul className="mt-2 space-y-1">
              <li>Gmail: imap.gmail.com:993</li>
              <li>Outlook: outlook.office365.com:993</li>
              <li>Yahoo: imap.mail.yahoo.com:993</li>
            </ul>
          </div>
        </form>
      </div>
    </div>
  );
}
