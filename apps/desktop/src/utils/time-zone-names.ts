/**
 * Time zone names as people write them today. The runtime's own list (ICU) and
 * CLDR's Windows table still use the name a zone was first registered under:
 * "Asia/Calcutta" for a user in India, who looks for Asia/Kolkata and finds
 * nothing. Both names mean the same zone, so only the display changes.
 */
const CURRENT_NAMES: ReadonlyMap<string, string> = new Map(Object.entries({
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
}));

const usable = new Map<string, boolean>();
/** Whether the system takes this as a time zone. */
export function isUsableTimeZone(timeZone: string): boolean {
  let value = usable.get(timeZone);
  if (value === undefined) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone }); value = true; } catch { value = false; }
    usable.set(timeZone, value);
  }
  return value;
}

/** The current name of a zone; the name as given when it has no newer one this runtime knows. */
export function currentTimeZoneName(timeZone: string): string {
  const current = CURRENT_NAMES.get(timeZone);
  return current && isUsableTimeZone(current) ? current : timeZone;
}

/** The city or area of a zone, as people write it: "New York" for America/New_York. */
export const timeZoneCity = (timeZone: string): string => timeZone.slice(timeZone.lastIndexOf('/') + 1).replace(/_/g, ' ');

/**
 * The zones somebody may mean who typed a name or a city: "new york", "kolk".
 * One entry is an answer, none means that there is no such place, and several
 * that they have to choose. A whole name, or a whole city, wins over a part.
 */
export function findTimeZones(typed: string): string[] {
  const wanted = typed.trim().replace(/_/g, ' ').toLowerCase();
  if (!wanted) return [];
  const names = timeZoneNames();
  const plain = (name: string) => name.replace(/_/g, ' ').toLowerCase();
  const whole = names.filter(name => plain(name) === wanted);
  if (whole.length) return whole;
  const cities = names.filter(name => timeZoneCity(name).toLowerCase() === wanted);
  if (cities.length) return cities;
  const renamed = [...CURRENT_NAMES.keys()].filter(name => timeZoneCity(name).toLowerCase() === wanted);
  if (renamed.length) return renamed.map(currentTimeZoneName);
  // An older or another name the system takes: "US/Eastern", "EST".
  if (isUsableTimeZone(typed.trim())) return [currentTimeZoneName(new Intl.DateTimeFormat('en-GB', { timeZone: typed.trim() }).resolvedOptions().timeZone)];
  return names.filter(name => timeZoneCity(name).toLowerCase().includes(wanted));
}

/** Every zone the system knows, by its current name, in order. */
export function timeZoneNames(): string[] {
  // In every runtime we ship, but not in this project's older Intl type library.
  const supported = (Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] }).supportedValuesOf?.('timeZone') ?? [];
  return [...new Set(['UTC', ...supported.map(currentTimeZoneName)])].sort();
}
