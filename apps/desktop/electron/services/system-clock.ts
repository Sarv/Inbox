import { errorDiagnostic, logger } from '@sarvinbox/core';
import { app, systemPreferences } from 'electron';

import type { SystemClock } from '../../src/utils/clock';

/** The Mac's own switch for the 24-hour clock, which its region does not show. */
function macOverride(): SystemClock['hourCycle'] | null {
  if (process.platform !== 'darwin') return null;
  if (systemPreferences.getUserDefault('AppleICUForce24HourTime', 'boolean')) return 'h23';
  return systemPreferences.getUserDefault('AppleICUForce12HourTime', 'boolean') ? 'h12' : null;
}

/** 12 or 24 hours, as the computer's region writes a time. */
function regionHourCycle(): SystemClock['hourCycle'] {
  // Not in this project's older Intl type library.
  const { hourCycle } = new Intl.DateTimeFormat(app.getSystemLocale(), { hour: 'numeric' }).resolvedOptions() as { hourCycle?: string };
  return hourCycle === 'h23' || hourCycle === 'h24' ? 'h23' : 'h12';
}

/** How this computer writes the time (see src/utils/clock.ts). Once the app is ready. */
export function readSystemClock(): SystemClock {
  // The app's words are English: on a computer in another language the day comes first.
  const language = app.getLocale().startsWith('en') ? app.getLocale() : 'en-GB';
  try {
    return { hourCycle: macOverride() ?? regionHourCycle(), language };
  } catch (error) {
    logger.warn('The clock setting of this computer could not be read; times are shown with AM and PM:', errorDiagnostic(error));
    return { hourCycle: 'h12', language };
  }
}
