import type { ComponentProps, ReactNode } from 'react';

import { EmailInput } from './EmailInput';

const FIELDS = {
  to: { label: 'To', placeholder: 'Recipients' },
  cc: { label: 'Cc', placeholder: 'Cc recipients' },
  bcc: { label: 'Bcc', placeholder: 'Bcc recipients' },
};

/** One recipient line of a composer, with the mark useComposerKeys finds its box by. */
export function RecipientRow({ field, children, ...input }: Omit<ComponentProps<typeof EmailInput>, 'placeholder' | 'label'> & {
  field: keyof typeof FIELDS;
  /** Beside the box: the Cc and Bcc buttons. */
  children?: ReactNode;
}) {
  const { label, placeholder } = FIELDS[field];
  return (
    <div className="flex items-center border-b border-border" {...{ [`data-${field}-input`]: true }}>
      <span className="pl-3 pr-[10px] py-2 text-xs text-muted-foreground min-h-[44px] flex items-center" aria-hidden>{label}</span>
      <EmailInput {...input} label={label} placeholder={placeholder} />
      {children}
    </div>
  );
}
