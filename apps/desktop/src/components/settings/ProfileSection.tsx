import { useEffect, useId, useState } from 'react';

import type { StoredAccount } from '../../store/types';

import { SettingsSection } from './SettingRow';
import type { AppSettings, SettingsTabProps } from './types';

const FIELDS: readonly { key: keyof AppSettings & `profile${string}`; label: string; type: string; placeholder: string }[] = [
  { key: 'profileName', label: 'Full Name', type: 'text', placeholder: 'Your name' },
  { key: 'profileTitle', label: 'Job Title', type: 'text', placeholder: 'What you do' },
  { key: 'profileCompany', label: 'Company', type: 'text', placeholder: 'Where you work' },
  { key: 'profileEmail', label: 'Email', type: 'email', placeholder: 'Your main address' },
  { key: 'profilePhone', label: 'Phone', type: 'tel', placeholder: 'With the country code' },
];

/** The name an account's provider gave for it, when it signs in through the browser. */
function useSignInName(email: string | undefined): string | undefined {
  const [names, setNames] = useState<readonly { email: string; displayName?: string }[]>([]);
  useEffect(() => {
    let current = true;
    window.electronAPI?.oauth?.listAccounts?.()
      .then((res) => { if (current && res?.success && res.data) setNames(res.data); })
      .catch(() => { /* no name to offer: the user types it */ });
    return () => { current = false; };
  }, []);
  return names.find((signIn) => signIn.email.toLowerCase() === email?.toLowerCase())?.displayName?.trim() || undefined;
}

interface ProfileSectionProps extends SettingsTabProps {
  /** The account that is open: what the app knows about the user already. */
  account: Pick<StoredAccount, 'email' | 'name'> | undefined;
}

/** Who the user is, for the mail they send and for the AI that helps to write it. */
export function ProfileSection({ settings, updateSetting, account }: ProfileSectionProps) {
  const id = useId();
  const signInName = useSignInName(account?.email);
  const known: [key: 'profileName' | 'profileEmail', value: string][] = [];
  const name = account?.name?.trim() || signInName;
  if (name && !settings.profileName) known.push(['profileName', name]);
  if (account?.email && !settings.profileEmail) known.push(['profileEmail', account.email]);

  return (
    <SettingsSection title="About you">
      <p className="text-sm text-muted-foreground mb-4 max-w-xl">
        People see your Full Name beside your address in the mail you send, unless the account has a name of its own (open the account above to give it one).
        The AI uses these details when it writes mail for you.
      </p>
      <div className="space-y-4 max-w-md">
        {/* Offered, never filled in by itself: the name goes out with every mail. */}
        {known.length > 0 && (
          <button
            type="button"
            onClick={() => known.forEach(([key, value]) => updateSetting(key, value))}
            className="text-left text-sm text-primary underline underline-offset-2 hover:text-primary/80"
          >
            Fill in “{known.map(([, value]) => value).join('” and “')}” from your account
          </button>
        )}
        {FIELDS.map(({ key, label, type, placeholder }) => (
          <div key={key}>
            <label htmlFor={`${id}-${key}`} className="block text-sm font-medium mb-1">{label}</label>
            <input
              id={`${id}-${key}`}
              type={type}
              value={settings[key] as string}
              onChange={(e) => updateSetting(key, e.target.value)}
              placeholder={placeholder}
              className="w-full px-3 py-2 bg-background border border-input rounded-md focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        ))}
      </div>
    </SettingsSection>
  );
}
