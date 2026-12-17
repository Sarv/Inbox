import { ExternalLink } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

/** What the section knows: still asking main, a count, or that main could not read the list. */
type SitesState = { kind: 'loading' } | { kind: 'count'; count: number } | { kind: 'unreadable' };

type SitesAnswer = { success: boolean; data?: { count: number }; error?: string } | undefined;

function stateOf(answer: SitesAnswer): SitesState {
  return answer?.success && typeof answer.data?.count === 'number'
    ? { kind: 'count', count: answer.data.count }
    : { kind: 'unreadable' };
}

function describe(state: SitesState): string {
  if (state.kind === 'loading') return 'Checking…';
  if (state.kind === 'unreadable') return "The list of sites couldn't be read, so every link asks before it opens.";
  if (state.count === 0) return 'None. Every link to another site asks before it opens in your browser.';
  return `${state.count.toLocaleString()} site${state.count === 1 ? '' : 's'} you chose “Don't ask again” for. Their secure (https) links open in your browser without asking.`;
}

/**
 * Security → Trusted & blocked links: the sites the link warning was told not
 * to ask about again, as a count, and a way to take that back.
 *
 * Main keeps the list (the external-link gate) and only ever answers how many
 * there are: the hosts are where the user has been, and the renderer has no
 * use for them. "Forget all" stays available when the list could not be read,
 * because forgetting is also how a damaged list is cleared.
 */
export function RememberedLinkSites() {
  const [state, setState] = useState<SitesState>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void (async () => {
      let answer: SitesAnswer;
      try {
        answer = await window.electronAPI.security?.getRememberedLinkSites?.();
      } catch {
        answer = undefined;
      }
      if (live) setState(stateOf(answer));
    })();
    return () => { live = false; };
  }, []);

  const forget = useCallback(async () => {
    setBusy(true);
    try {
      setState(stateOf(await window.electronAPI.security?.forgetRememberedLinkSites?.()));
    } catch {
      setState({ kind: 'unreadable' });
    } finally {
      setBusy(false);
    }
  }, []);

  const nothingToForget = state.kind === 'loading' || (state.kind === 'count' && state.count === 0);

  return (
    <section data-testid="remembered-link-sites">
      <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
        Sites that open without asking
      </h2>
      <div className="rounded-lg border border-border p-3 flex items-center gap-3 text-sm">
        <ExternalLink className="h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p role="status">{describe(state)}</p>
          <p className="text-xs text-muted-foreground">
            Any other web link shows a warning that names the site before it opens, except the app&apos;s own
            links (such as sarv.com). Links through a redirect, link-checking or link-shortening service, such
            as Safe Links or bit.ly, always ask, and so do links that are not secure (http) or go to an unusual
            port. Links to email addresses open without asking.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void forget()}
          disabled={busy || nothingToForget}
          className="shrink-0 px-2.5 py-1 rounded-md border border-border text-xs hover:bg-muted/60 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Forget all
        </button>
      </div>
    </section>
  );
}
