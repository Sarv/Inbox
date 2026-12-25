import { useId, useRef, useState } from 'react';

import { currentTimeZoneName, findTimeZones, timeZoneCity, timeZoneNames } from '../../utils/time-zone-names';

import { inputClass } from './calendar-view';

/** "GMT+5:30", for the time zone list. */
function offsetName(timeZone: string): string {
  try { return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' as 'short' }).formatToParts(Date.now()).find(part => part.type === 'timeZoneName')?.value ?? ''; } catch { return ''; }
}

interface TimeZoneInputProps { label: string; value: string; onChange: (timeZone: string) => void; describedBy?: string; autoFocus?: boolean }

/**
 * A time zone chosen from a list that is searched by typing: "kolk" finds
 * Asia/Kolkata, in the list, and also when the field is left with only that
 * typed. The list is made when the field is first used, because it asks the
 * system for the offset of some four hundred zones.
 */
export function TimeZoneInput({ label, value, onChange, describedBy, autoFocus }: TimeZoneInputProps) {
  const list = useId();
  const [zones, setZones] = useState<Array<{ name: string; offset: string }>>([]);
  const open = () => { if (!zones.length) setZones(timeZoneNames().map(name => ({ name, offset: offsetName(name) }))); };
  const problem = useId();
  const [notFound, setNotFound] = useState<string | null>(null);
  const typedIn = useRef(false);
  /** Shown under the field, and it keeps the form from being saved with a zone nobody knows. */
  const report = (input: HTMLInputElement, text: string | null) => { input.setCustomValidity(text ?? ''); setNotFound(text); };
  /** What was typed becomes the zone it names. A zone nobody touched stays as it is. */
  const settle = (input: HTMLInputElement) => {
    if (!typedIn.current) return;
    typedIn.current = false;
    const text = input.value;
    const typed = text.trim();
    const found = findTimeZones(typed);
    if (found.length === 1 && found[0] !== text) onChange(found[0]!);
    report(input, !typed || found.length === 1 ? null : found.length ? `Several time zones fit “${typed}”. Choose one from the list.` : `No time zone found for “${typed}”.`);
  };
  return <>
    <input autoFocus={autoFocus} aria-label={label} aria-describedby={[describedBy, notFound && problem].filter(Boolean).join(' ') || undefined} aria-invalid={notFound ? true : undefined} list={list} autoComplete="off" spellCheck={false} placeholder="Search for a city" value={currentTimeZoneName(value)}
      onFocus={focus => { open(); focus.currentTarget.select(); }} onChange={change => { typedIn.current = true; report(change.currentTarget, null); onChange(change.target.value); }}
      onBlur={blur => settle(blur.currentTarget)} onKeyDown={key => { if (key.key === 'Enter') settle(key.currentTarget); }} className={inputClass} />
    <datalist id={list}>{zones.map(zone => <option key={zone.name} value={zone.name}>{`${timeZoneCity(zone.name)} · ${zone.offset}`}</option>)}</datalist>
    {notFound && <span id={problem} role="alert" className="font-normal text-destructive">{notFound}</span>}
  </>;
}
