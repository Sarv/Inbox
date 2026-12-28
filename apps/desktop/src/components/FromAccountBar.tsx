import { accountDisplayLabel } from '../store/helpers';
import type { StoredAccount } from '../store/types';
import { readAppSettings } from '../utils/app-settings';

import { SenderNameLine } from './SenderNameLine';

/**
 * "From: ● account" strip above an inline composer — shown when the mail goes
 * out from an account other than the active one, so nobody sends from the
 * wrong mailbox by accident (see resolveInlineSendingAccount), or as `alias`.
 * `nameOnly`: it is the active account, so only the name recipients see is news.
 */
export function FromAccountBar({ account, accounts, alias, nameOnly = false }: {
  account: StoredAccount; accounts: StoredAccount[]; alias?: string; nameOnly?: boolean;
}) {
  return (
    <div className="px-3 py-1.5 border-b border-border">
      {!nameOnly && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>From:</span>
          <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ backgroundColor: account.color ?? 'hsl(var(--primary))' }} />
          <span className="font-medium text-foreground truncate">{alias ?? accountDisplayLabel(accounts, account.id)}</span>
        </div>
      )}
      <SenderNameLine address={alias ?? account.email} accountName={account.name} fullName={readAppSettings().profileName} />
    </div>
  );
}
