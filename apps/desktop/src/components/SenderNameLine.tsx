import { senderNameFor } from '@sarvinbox/core/sender-name';

interface SenderNameLineProps {
  /** The address the mail goes out from. */
  address: string;
  /** The name the user gave that account, if any. */
  accountName: string | undefined;
  /** Full Name from Settings: what a personal address shows otherwise. */
  fullName: string | undefined;
  /** Where a name is typed, when there is none; the name field itself says it is above. */
  noNameHint?: string;
}

/**
 * What recipients will see in From: main writes the header by the same rule
 * (`senderNameFor`). Information only, so having no name never blocks a send.
 */
export function SenderNameLine({ address, accountName, fullName, noNameHint = 'Add a name in Settings, Accounts.' }: SenderNameLineProps) {
  const name = senderNameFor(address, accountName, fullName);
  return (
    <p className="text-xs text-muted-foreground truncate">
      {name ? `Recipients see: ${name} <${address}>` : `Recipients see only the address. ${noNameHint}`}
    </p>
  );
}
