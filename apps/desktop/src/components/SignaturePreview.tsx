import { useMemo } from 'react';

import { useResolvedTheme } from '../appearance/use-appearance';
import { applyEmailDarkMode } from '../utils/email-dark-mode';

import { SandboxedEmailBody } from './SandboxedEmailBody';

/**
 * The signature under a message being written, on the composer's own background.
 * Drawn on the white page a received mail gets, it was a bright band across a
 * dark composer. Its own colours are moved for a dark page too, or black text
 * would be black on black. Only the preview: the signature is sent as it is.
 */
export function SignaturePreview({ html }: { html: string }) {
  const isDark = useResolvedTheme() === 'dark';
  const shown = useMemo(() => applyEmailDarkMode(html, { enabled: true, isDark }).html, [html, isDark]);
  if (!html) return null;
  // Its own pictures always load; the padding keeps its last row from being cut.
  return <SandboxedEmailBody html={shown} transparentCanvas className="px-4 py-2 text-sm" heightPadding={12} blockRemoteImages={false} />;
}
