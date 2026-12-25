import { BellDot, Check, KeyRound, Plus, ShieldAlert, UserPlus } from 'lucide-react';
import { useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useClickAway } from '../hooks/useClickAway';
import { useRefusedAccounts } from '../hooks/useRefusedAccounts';
import { ADD_AGAIN, openAddAccount } from '../store/accounts-to-add';
import { useEmailStore } from '../store/email-store';
import { accountHost, isAccountEmailDuplicated } from '../store/helpers';
import { backgroundSecurityTooltip, refusedAccountsSummary, signInRefusalLabel } from '../utils/background-security';

import { AccountSelectorTrigger } from './AccountSelectorTrigger';
import { Tooltip } from './Tooltip';

/** Sidebar account switcher: shows the active account, lists the others, and
 *  offers "Add account". Hidden until at least one account exists. */
export function AccountSwitcher() {
  const refused = useRefusedAccounts();
  const { accounts, accountsToAdd, activeAccountId, selectAccount, accountUnread } = useEmailStore(
    useShallow((s) => ({
      accounts: s.accounts,
      accountsToAdd: s.accountsToAdd,
      activeAccountId: s.activeAccountId,
      selectAccount: s.selectAccount,
      accountUnread: s.accountUnread,
    })),
  );
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useClickAway(ref, open, () => setOpen(false));

  if (accounts.length === 0) return null;
  const active = accounts.find((a) => a.id === activeAccountId) ?? accounts[0];

  // Same address can be connected via different providers (e.g. sarv vs gmail
  // IMAP). When an email is duplicated, show the IMAP host to disambiguate.
  // Shared helpers (store/helpers) so this logic lives in ONE place.
  const hostOf = (a: (typeof accounts)[number]) => accountHost(a);
  const isDupEmail = (a: (typeof accounts)[number]) => isAccountEmailDuplicated(accounts, a.email);
  const unreadOf = (a: (typeof accounts)[number]) => accountUnread[a.id] ?? 0;
  // Highlight the collapsed switcher when ANOTHER account has unread — so you
  // notice without opening the dropdown.
  const hasOtherUnread = accounts.some((a) => a.id !== activeAccountId && unreadOf(a) > 0);
  // Another account its server refused — it cannot connect securely (CASA M-5 /
  // 4.1.2), or its password was rejected — outranks unread mail: it is not
  // receiving any. Not for the active account, whose own banner speaks for it;
  // the list below marks that one too.
  const others = [...refused.values()].filter((a) => a.id !== activeAccountId);
  const othersSignIn = others.some((a) => a.code === 'AUTH_REFUSED');

  return (
    <div className="px-3 pt-3" ref={ref}>
      <div className="relative">
        <AccountSelectorTrigger
          onClick={() => setOpen((o) => !o)}
          title="Switch account"
          onEscape={() => setOpen(false)}
          expanded={open}
          label={active?.email ?? 'Account'}
          secondaryLabel={active && isDupEmail(active) ? hostOf(active) : undefined}
          avatar={<span
            className="h-6 w-6 rounded-full flex items-center justify-center text-xs font-semibold shrink-0 text-white"
            style={{ backgroundColor: active?.color ?? '#2563eb' }}
          >
            {(active?.email?.[0] || '?').toUpperCase()}
          </span>}
          indicator={others.length > 0 ? (
            <Tooltip content={refusedAccountsSummary(others)} delayMs={40}>
              {othersSignIn
                ? <KeyRound className="h-4 w-4 text-destructive shrink-0" aria-label={refusedAccountsSummary(others)} />
                : <ShieldAlert className="h-4 w-4 text-destructive shrink-0" aria-label="An account can't connect securely" />}
            </Tooltip>
          ) : hasOtherUnread ? (
            <Tooltip content="Unread mail in another account" delayMs={40}>
              <BellDot className="h-4 w-4 text-[#e56910] shrink-0" aria-label="Unread mail in another account" />
            </Tooltip>
          ) : undefined}
        />

        {open && (
          <div role="menu" aria-label="Accounts" className="absolute left-0 right-0 z-30 mt-1 rounded-md border border-border bg-background shadow-lg p-1">
            {accounts.map((a) => {
              const refusal = refused.get(a.id);
              const signInRefusal = signInRefusalLabel(refusal);
              return (
              <button
                key={a.id}
                onClick={() => { setOpen(false); if (a.id !== activeAccountId) selectAccount(a.id); }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-sm hover:bg-muted/50 text-left"
              >
                <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: a.color ?? '#2563eb' }} />
                <span className="flex-1 min-w-0">
                  <span className="block truncate">{a.email}</span>
                  {isDupEmail(a) && (
                    <span className="block truncate text-[11px] text-muted-foreground">{hostOf(a)}</span>
                  )}
                  {signInRefusal && (
                    <span className="block truncate text-[11px] text-destructive">{signInRefusal}</span>
                  )}
                </span>
                {/* Unread marker (BellDot) — NOT on the active account, since its
                    folders are already visible. Distinct from the account-color dots. */}
                {refusal && (
                  <Tooltip content={backgroundSecurityTooltip(refusal.code, refusal.provider)} delayMs={40}>
                    {signInRefusal
                      ? <KeyRound className="h-4 w-4 text-destructive shrink-0" aria-label={signInRefusal} />
                      : <ShieldAlert className="h-4 w-4 text-destructive shrink-0" aria-label="Can't connect securely" />}
                  </Tooltip>
                )}
                {unreadOf(a) > 0 && a.id !== activeAccountId && (
                  <Tooltip content="Unread mail" delayMs={40}>
                    <BellDot className="h-4 w-4 text-[#e56910] shrink-0" aria-label="Unread mail" />
                  </Tooltip>
                )}
                {a.id === activeAccountId && <Check className="h-3.5 w-3.5 text-primary shrink-0" />}
              </button>
              );
            })}
            {/* Lost with the app's saved data: no mailbox to switch to until it is added. */}
            {accountsToAdd?.map((account) => (
              <button
                key={account.id}
                onClick={() => { setOpen(false); openAddAccount(account.id); }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-sm hover:bg-muted/50 text-left"
              >
                <UserPlus className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <span className="flex-1 min-w-0">
                  <span className="block truncate text-muted-foreground">{account.email}</span>
                  <span className="block truncate text-[11px] text-amber-700 dark:text-amber-400">{ADD_AGAIN}</span>
                </span>
              </button>
            ))}
            <div className="my-1 border-t border-border" />
            <button
              onClick={() => { setOpen(false); openAddAccount(); }}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-sm text-primary hover:bg-muted/50 text-left"
            >
              <Plus className="h-4 w-4" /> Add account
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
