import { Puzzle, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useEmailStore } from '../store/email-store';
import { formatExpiryCountdown } from '../utils/format-time';
import { openEmailFromNotification } from '../utils/open-email-from-notification';

import { CopyButton } from './CopyButton';
import { Tooltip } from './Tooltip';

/**
 * Cards extensions ask the app to show.
 *
 * This is the UI half of the `ui:notify` permission. An extension that spots a
 * verification code has something worth putting in front of the user right
 * then — a tag on the message would be found minutes later, which for a code
 * that expires in five is the same as not finding it. So the card carries the
 * value itself, a copy button, and a live countdown to the moment it stops
 * working.
 *
 * Everything rendered here was sanitised in the main process
 * (`sanitizeExtensionNotification`): strings are capped, malformed fields are
 * dropped, and the card id is namespaced by extension so one extension cannot
 * replace or dismiss another's card. React escapes the text, so nothing an
 * extension returns can become markup.
 *
 * Kept separate from `InAppNotification` — that one mirrors OS notifications
 * about new mail and lives in the top-right; these are extension output, live
 * in the bottom-right (CornerNotices), and stay until they expire or are dismissed.
 */
interface NotificationField {
  label: string;
  value: string;
  copyable?: boolean;
  emphasis?: boolean;
}

interface NotificationCard {
  id: string;
  extensionId: string;
  title: string;
  body?: string;
  fields?: NotificationField[];
  expiresAt?: number;
  timeoutMs?: number;
  emailId?: string;
  accountId?: string;
  /** Raised before the window was there to show it. */
  held?: boolean;
}

/** A fourth card pushes the oldest out, which has been seen. A held one has not: it waits for a free place. */
const MAX_VISIBLE = 3;

type CardAction = 'copy' | 'dismiss' | 'expire' | 'open';

export function ExtensionNotification() {
  const [cards, setCards] = useState<NotificationCard[]>([]);
  // One clock for every card, not one timer each: the cards all tick together,
  // and a timer per card would keep re-rendering the whole stack anyway.
  const [now, setNow] = useState(() => Date.now());
  const timeouts = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const visible = useMemo(() => cards.slice(0, MAX_VISIBLE), [cards]);
  // Which mailbox is on screen. Read through a ref so that switching accounts
  // does not rebuild `report` and, through it, every card's callbacks.
  const activeAccountId = useEmailStore((state) => state.activeAccountId);
  const activeAccountRef = useRef(activeAccountId);
  activeAccountRef.current = activeAccountId;

  /**
   * Tell the extension that raised a card what the reader just did with it.
   *
   * This is the return leg of `ui:notify`: without it a card is a dead end —
   * the extension can show a verification code but never learn that the reader
   * took it, so it cannot file the message, stop watching for a newer code, or
   * do anything else that follows from the click. Reporting is deliberately
   * one-way and best-effort: the card is already doing its job locally, and a
   * disabled or crashed extension must not make the copy button look broken.
   */
  const report = useCallback(
    (card: NotificationCard, action: CardAction, extra?: { fieldIndex?: number; fieldLabel?: string }) => {
      void window.electronAPI?.extensions
        ?.cardAction?.(card.id, {
          action,
          emailId: card.emailId,
          accountId: card.accountId,
          // The card says which account raised it; this says which one the
          // reader is actually in. They differ whenever one message reached
          // two accounts and the extension drew a single card for it.
          ...(activeAccountRef.current ? { activeAccountId: activeAccountRef.current } : {}),
          ...extra,
        })
        .catch(() => {
          /* the extension is gone or refused it; the card still behaved normally */
        });
    },
    []
  );

  const remove = useCallback((id: string) => {
    setCards((current) => current.filter((card) => card.id !== id));
    const timer = timeouts.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timeouts.current.delete(id);
    }
  }, []);

  /** Take the card away by itself after `delayMs`, in place of an earlier plan for its id. */
  const expireIn = useCallback((card: NotificationCard, delayMs: number) => {
    clearTimeout(timeouts.current.get(card.id));
    timeouts.current.set(
      card.id,
      setTimeout(() => {
        // 'expire' is distinct from 'dismiss': nobody acted, the value
        // simply stopped being true. An extension treats the two
        // differently (a code that went unused is worth re-offering).
        report(card, 'expire');
        remove(card.id);
      }, Math.max(0, delayMs))
    );
  }, [remove, report]);

  useEffect(() => {
    const api = window.electronAPI?.extensions;
    const show = (card: NotificationCard) => {
      setCards((current) => {
        // Same id replaces in place rather than stacking a second copy — that
        // is what makes a card updatable (a countdown restarting, a value
        // corrected) instead of a queue of near-identical cards.
        const others = current.filter((existing) => existing.id !== card.id);
        const live = others.filter((existing) => !existing.held);
        const held = others.filter((existing) => existing.held);
        return card.held ? [...live, card, ...held] : [...[card, ...live].slice(0, MAX_VISIBLE), ...held];
      });

      // What was planned for the card this one replaces no longer holds.
      clearTimeout(timeouts.current.get(card.id));
      timeouts.current.delete(card.id);
      if (card.expiresAt) expireIn(card, card.expiresAt - Date.now());
    };
    const offNotify = api?.onNotify?.(show);

    const offDismiss = api?.onDismiss?.(({ id }: { id: string }) => remove(id));

    // Only now that a card can be shown: an extension that stopped working, or warned of
    // a renewal, while the app was starting told a window that was not listening yet.
    void api?.takeHeldProblems?.().then(
      (held) => held.forEach((card) => show({ ...(card as NotificationCard), held: true })),
      () => {
        /* Settings still says what is wrong with it. */
      }
    );

    return () => {
      try { offNotify?.(); } catch { /* listener already gone */ }
      try { offDismiss?.(); } catch { /* listener already gone */ }
    };
    // The extension's own `ui.dismiss` is NOT reported back — it already knows.
  }, [remove, expireIn]);

  // `timeoutMs` is time on screen: a card that waits behind others has not had any yet.
  // `expiresAt` wins over it: a card that says when it stops being true should not
  // disappear earlier for an unrelated reason.
  useEffect(() => {
    for (const card of visible) {
      if (!card.expiresAt && card.timeoutMs && card.timeoutMs > 0 && !timeouts.current.has(card.id)) expireIn(card, card.timeoutMs);
    }
  }, [visible, expireIn]);

  // Only run the clock while a card is actually counting down.
  const hasCountdown = useMemo(() => visible.some((card) => !!card.expiresAt), [visible]);
  useEffect(() => {
    if (!hasCountdown) return;
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [hasCountdown]);

  useEffect(() => {
    const timers = timeouts.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  if (cards.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 w-[340px] max-w-[calc(100vw-2rem)]">
      {visible.map((card) => (
        <div
          key={card.id}
          className="group bg-card border border-border rounded-lg shadow-2xl overflow-hidden animate-in slide-in-from-bottom-4 fade-in duration-200"
        >
          <div className="flex items-start gap-3 p-3">
            <div className="p-1.5 bg-primary/10 rounded-md shrink-0">
              <Puzzle className="h-4 w-4 text-primary" />
            </div>

            <div className="flex-1 min-w-0">
              <div className="flex items-baseline gap-2">
                <div className="text-sm font-medium truncate flex-1">{card.title}</div>
                {card.expiresAt && (
                  <div
                    className={`text-xs tabular-nums shrink-0 ${
                      card.expiresAt - now <= 60_000 ? 'text-destructive' : 'text-muted-foreground'
                    }`}
                  >
                    {formatExpiryCountdown(card.expiresAt, now)}
                  </div>
                )}
              </div>

              {card.body && (
                <div className="text-xs text-muted-foreground line-clamp-4">{card.body}</div>
              )}

              {card.fields && card.fields.length > 0 && (
                <div className="mt-2 flex flex-col gap-1.5">
                  {card.fields.map((field, index) => (
                    <div key={`${card.id}:${index}`} className="flex items-center gap-2 min-w-0">
                      <div className="flex-1 min-w-0">
                        {field.label && (
                          <div className="text-[11px] text-muted-foreground truncate">
                            {field.label}
                          </div>
                        )}
                        <div
                          className={
                            field.emphasis
                              ? 'font-mono text-lg font-semibold tracking-wider truncate'
                              : 'text-sm truncate'
                          }
                        >
                          {field.value}
                        </div>
                      </div>
                      {field.copyable && (
                        <CopyButton
                          value={field.value}
                          label={`Copy ${field.label || 'value'}`}
                          iconOnly
                          onCopied={() =>
                            report(card, 'copy', { fieldIndex: index, fieldLabel: field.label })
                          }
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}

              {card.emailId && (
                <Tooltip content="Open the message this is about" delayMs={40}>
                  <button
                    type="button"
                    onClick={() => {
                      report(card, 'open');
                      openEmailFromNotification(card.emailId!, card.accountId);
                    }}
                    className="mt-2 text-xs text-primary hover:underline"
                  >
                    Open the message
                  </button>
                </Tooltip>
              )}
            </div>

            <Tooltip content="Dismiss" delayMs={40}>
              <button
                type="button"
                onClick={() => {
                  report(card, 'dismiss');
                  remove(card.id);
                }}
                aria-label="Dismiss"
                className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </Tooltip>
          </div>
        </div>
      ))}
    </div>
  );
}
