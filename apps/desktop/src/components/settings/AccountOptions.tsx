import type { AccountDetails, StoredAccount } from '../../store/types';
import { LabelColorPicker } from '../LabelColorPicker';

interface AccountOptionsProps {
  account: StoredAccount;
  /** Every account: All Inboxes exists only beside a second one, and needs at least one in it. */
  accounts: readonly StoredAccount[];
  onChange: (changes: AccountDetails) => void;
}

/** What one account looks like and where it shows up. Each choice is saved at once. */
export function AccountOptions({ account, accounts, onChange }: AccountOptionsProps) {
  const listed = account.includeInUnified !== false;
  const onlyOneListed = listed && accounts.every((other) => other.id === account.id || other.includeInUnified === false);

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">In Sarv Inbox</h3>
      <div className="flex items-center gap-3 text-sm">
        <LabelColorPicker
          name="Account color"
          value={account.color ?? '#2563eb'}
          initial={account.email[0]?.toUpperCase()}
          presetsOnly
          onChange={(color) => onChange({ color })}
        />
        <span>
          Color
          <span className="block text-xs text-muted-foreground">Marks this account in the list of accounts, and its mail in All Inboxes.</span>
        </span>
      </div>

      {accounts.length > 1 && (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={listed}
            disabled={onlyOneListed}
            onChange={(e) => onChange({ includeInUnified: e.target.checked })}
            className="mt-0.5 rounded"
          />
          <span>
            Show in All Inboxes
            <span className="block text-xs text-muted-foreground">
              {onlyOneListed ? 'All Inboxes needs at least one account, and this is the only one in it.' : 'Its own Inbox stays as it is.'}
            </span>
          </span>
        </label>
      )}

      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={account.notify !== false}
          onChange={(e) => onChange({ notify: e.target.checked })}
          className="mt-0.5 rounded"
        />
        <span>
          Notifications
          <span className="block text-xs text-muted-foreground">
            New mail in this account may notify you. Which mail does is chosen under Settings, General.
          </span>
        </span>
      </label>
    </div>
  );
}
