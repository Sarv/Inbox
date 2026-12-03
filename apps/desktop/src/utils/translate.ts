import { TRANSLATE_MAX_CHARS } from '@sarvinbox/core/app-links';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

const log = createLogger('translate');

/** The language the Translate menu item translates into. */
export const TRANSLATE_TARGET_LANGUAGE = 'en';

/**
 * The Translate menu item. Only WHAT to translate crosses to main — the
 * message's text, cut to TRANSLATE_MAX_CHARS, and the target language. Main
 * builds the Google Translate address itself and opens it without the link
 * warning, because the user chose the app's own command. No URL is built here:
 * the renderer cannot choose where the browser goes.
 */
export function openTranslation(email: { cleanBody?: unknown; rawBody?: unknown } | null | undefined): void {
  if (!email) return;
  const body = email.cleanBody || email.rawBody || '';
  const text = typeof body === 'string' ? body : '';
  window.electronAPI.app
    .openTranslation(text.substring(0, TRANSLATE_MAX_CHARS), TRANSLATE_TARGET_LANGUAGE)
    .catch((error: unknown) => {
      // The failure's kind only: nothing of the message's text.
      log.warn('Translate could not be opened:', errorDiagnostic(error));
    });
}
