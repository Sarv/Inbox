import { useEmailStore } from '../store/email-store';
import { accountDisplayLabel } from '../store/helpers';

/**
 * " — asha@acme.example" in the heading of a list that belongs to one account: whose list it is.
 * The open account's, unless the page shows another one's (`accountId`).
 */
export function OpenAccountLabel({ accountId }: { accountId?: string }) {
  const label = useEmailStore((s) => accountDisplayLabel(s.accounts, accountId ?? s.activeAccountId ?? undefined));
  if (!label) return null;
  return <span className="ml-2 normal-case tracking-normal font-normal text-muted-foreground/70">— {label}</span>;
}
