import type { ReactNode } from 'react';

/** One group of settings under a heading. */
export function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="border-b border-border pb-6">
      <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">{title}</h3>
      {children}
    </div>
  );
}

interface SettingRowProps {
  title: string;
  /** What the setting does, in one or two plain sentences. */
  help?: ReactNode;
  /** For a control taller than the words beside it. */
  alignTop?: boolean;
  /** The control. */
  children: ReactNode;
}

/** One setting: what it is on the left, its control on the right. In a narrow window the words give way, not the control. */
export function SettingRow({ title, help, alignTop, children }: SettingRowProps) {
  return (
    <div className={`grid grid-cols-[minmax(0,26rem)_auto] ${alignTop ? 'items-start' : 'items-center'} justify-between gap-6 py-3`}>
      <div>
        <div className="font-medium">{title}</div>
        {help && <div className="text-sm text-muted-foreground">{help}</div>}
      </div>
      {children}
    </div>
  );
}

/** A choice from a short list, for the right side of a {@link SettingRow}. */
export function SettingSelect({ label, value, options, onChange }: {
  /** The setting's name, for a screen reader. */
  label: string;
  value: number;
  options: readonly { value: number; label: string }[];
  onChange: (value: number) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      className="px-3 py-1.5 bg-background border border-border rounded text-sm"
    >
      {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );
}
