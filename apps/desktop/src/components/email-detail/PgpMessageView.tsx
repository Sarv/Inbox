import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { Download, Loader2, Lock, Paperclip, RotateCw, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { isOptimisticSentId, type JustSent } from '../../utils/optimistic-sent';
import { messageAccountOf } from '../../utils/pane-account';
import { remoteImageFactsOf } from '../../utils/remote-images';
import { UnscannedAttachmentNotice } from '../attachment-viewer/AttachmentDownloadStatus';
import { formatSize } from '../attachment-viewer/AttachmentViewer';
import { PgpNotice, PgpUnlockForm } from '../PgpUnlockPrompt';
import { SandboxedEmailBody } from '../SandboxedEmailBody';
import { Tooltip } from '../Tooltip';

import { pgpBadge, pgpFailureView, type PgpBadge, type PgpViewResult } from './pgp-view-model';
import { PlainTextBody } from './PlainTextBody';

export interface PgpMessageViewProps {
  email: {
    id: string;
    accountId?: string;
    pgpStatus?: 'encrypted' | 'signed' | null;
    fromAddress?: string;
    tags?: string | null;
    authStatus?: string | null;
  } & JustSent;
  /** Account stamped on the reading pane when a thread row has none. */
  paneAccountId?: string | null;
  /** The stored body — what an unencrypted (or only signed) message shows. */
  children: ReactNode;
}

type OpenState = { phase: 'opening' } | { phase: 'done'; view: PgpViewResult };

const BADGE_STYLE: Record<PgpBadge['tone'], string> = {
  good: 'border-emerald-500/30 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300',
  neutral: 'border-border bg-muted text-muted-foreground',
  bad: 'border-red-500/40 bg-red-500/[0.08] text-red-700 dark:text-red-300',
};
const BADGE_ICON = { good: ShieldCheck, neutral: ShieldQuestion, bad: ShieldAlert } as const;

function PgpBadgeChip({ badge, encrypted }: { badge: PgpBadge; encrypted: boolean }) {
  const Icon = encrypted && badge.tone === 'good' ? Lock : BADGE_ICON[badge.tone];
  return (
    <Tooltip content={badge.detail} delayMs={40} maxWidth={320}>
      <span
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${BADGE_STYLE[badge.tone]}`}
        aria-label={badge.detail}
        data-pgp-badge={badge.tone}
      >
        <Icon className="h-3.5 w-3.5" />
        {badge.label}
      </span>
    </Tooltip>
  );
}

/** Encrypted, and nothing known about a signature: said of a message before main can be asked. */
const SENT_ENCRYPTED = pgpBadge(true, { status: 'none', fromMatches: false })!;

/**
 * What a message sent encrypted a moment ago says about itself: the mark, and
 * the names of the files that went inside it. There is nothing to save yet: main
 * has no such message until its Sent copy is written.
 */
export function JustSentEncrypted({ sentFiles = [] }: JustSent) {
  return (
    <div className="flex max-w-full flex-wrap items-center gap-1.5">
      <PgpBadgeChip badge={SENT_ENCRYPTED} encrypted />
      {sentFiles.map((file, at) => (
        <span key={at} className="inline-flex max-w-xs items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-xs">
          <Paperclip className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
          <span className="truncate">{file.filename ?? file.name}</span>
          <span className="flex-shrink-0 text-muted-foreground">{formatSize(file.size)}</span>
        </span>
      ))}
    </div>
  );
}

/**
 * Opens one message, once for everybody who asks at the same time. A passphrase
 * that fits several keys announces each of them, and the form asks as well: the
 * message was decrypted for every one of them. Asked while it is being opened,
 * a message that stays locked is opened once more, because the key may have
 * been unlocked after that opening began. Opened, it is not opened again.
 */
function sharedOpening(emailId: string, accountId: string | undefined): () => Promise<PgpViewResult> {
  let running: Promise<PgpViewResult> | null = null;
  let askedAgain = false;
  let opened = false;
  const open = async (): Promise<PgpViewResult> => {
    for (;;) {
      askedAgain = false;
      try {
        const view = await window.electronAPI.pgp.open(emailId, accountId);
        opened = view.ok;
        if (view.ok || view.code !== 'locked' || !askedAgain) return view;
      } catch (error) {
        if (!askedAgain) throw error;
      }
    }
  };
  return () => {
    if (running) askedAgain = true;
    else {
      const mine = open();
      running = mine;
      const over = () => { if (!opened) running = null; };
      mine.then(over, over);
    }
    return running!;
  };
}

/**
 * The reader for OpenPGP mail. An encrypted message's stored body is only a
 * placeholder, so this opens it from the message source (in the main process)
 * and shows the plaintext for as long as the card is on screen — it is never
 * written anywhere. A signed message shows its stored body with a badge.
 */
export function PgpMessageView({ email, paneAccountId, children }: PgpMessageViewProps) {
  // A message sent a moment ago has its text in its row, in this window only: main has nothing to open.
  const justSent = isOptimisticSentId(email.id);
  const status = justSent ? null : email.pgpStatus ?? null;
  const accountId = messageAccountOf(email, paneAccountId) ?? undefined;
  const [state, setState] = useState<OpenState>({ phase: 'opening' });
  const [attempt, setAttempt] = useState(0);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [unscannedSave, setUnscannedSave] = useState<{ emailId: string; accountId?: string; index: number }>();

  const open = useMemo(() => sharedOpening(email.id, accountId), [email.id, accountId]);
  useEffect(() => {
    if (!status) return undefined;
    let current = true;
    setState({ phase: 'opening' });
    open()
      .then((view) => current && setState({ phase: 'done', view }))
      // A rejected bridge reads like any other failure to open — never the rejection's own text.
      .catch(() => current && setState({ phase: 'done', view: { ok: false, code: 'failed', error: PGP_FAILURE_MESSAGE } }));
    return () => {
      current = false;
    };
  }, [open, status, attempt]);

  // Unlocked elsewhere (the composer, Settings, another message): open this one
  // too. The passphrase form stays as it is while that key did not open it.
  const locked = state.phase === 'done' && !state.view.ok && state.view.code === 'locked';
  useEffect(() => {
    if (!locked) return undefined;
    let current = true;
    const unsubscribe = window.electronAPI.pgp.onUnlocked(() => {
      open()
        .then((view) => {
          if (current) setState({ phase: 'done', view });
        })
        .catch(() => { /* still locked as far as this screen knows; the form is there */ });
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [locked, open]);

  if (justSent && email.pgpStatus === 'encrypted') {
    return (
      <>
        <div className="mb-3"><JustSentEncrypted sentFiles={email.sentFiles} /></div>
        {children}
      </>
    );
  }
  if (!status) return <>{children}</>;

  const view = state.phase === 'done' ? state.view : null;
  const badge = view?.ok ? pgpBadge(view.wasEncrypted, view.signature) : null;
  const badgeRow = badge && (
    <div className="mb-3 flex">
      <PgpBadgeChip badge={badge} encrypted={view?.ok === true && view.wasEncrypted} />
    </div>
  );

  if (status === 'signed' || (view?.ok && !view.wasEncrypted)) {
    return (
      <>
        {badgeRow}
        {children}
      </>
    );
  }

  if (!view) {
    return (
      <div className="flex items-center justify-center py-8 text-muted-foreground" role="status">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" />
        Decrypting…
      </div>
    );
  }

  if (!view.ok) {
    const failure = pgpFailureView(view.code, view.error);
    // After the passphrase was tried: open the message again. Still locked →
    // the form says so (the one sentence) and stays for another try; anything
    // else is what the reader shows now. Never a count of keys unlocked.
    const recheckOpen = async () => {
      const reopened = await open();
      if (!reopened.ok && reopened.code === 'locked') return false;
      setState({ phase: 'done', view: reopened });
      return true;
    };
    return (
      <PgpNotice title={failure.title} detail={failure.detail} hint={failure.hint}>
        {failure.canUnlock && <PgpUnlockForm recheck={recheckOpen} />}
        {failure.canRetry && (
          <button
            onClick={() => setAttempt((n) => n + 1)}
            className="mt-2 inline-flex items-center gap-1 rounded px-3 py-1 text-sm text-primary hover:bg-primary/10"
          >
            <RotateCw className="h-3.5 w-3.5" />
            Try again
          </button>
        )}
      </PgpNotice>
    );
  }

  const save = async (index: number) => {
    setSaveError(null);
    setUnscannedSave(undefined);
    const result = await window.electronAPI.pgp.saveAttachment(email.id, accountId, index);
    if (!result.success) setSaveError(result.error);
    else if (result.data?.saved === true && result.data.notScanned === true) {
      setUnscannedSave({ emailId: email.id, accountId, index });
    }
  };

  return (
    <>
      {badgeRow}
      <div className="max-w-none">
        {view.contentType === 'html' ? (
          <SandboxedEmailBody html={view.body} remoteImagesFrom={remoteImageFactsOf(email, paneAccountId)} />
        ) : (
          <PlainTextBody text={view.body} />
        )}
      </div>
      {view.attachments.length > 0 && (
        <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-4">
          {view.attachments.map((attachment) => (
            <div key={attachment.index}>
              <Tooltip content={`Save ${attachment.name}`} delayMs={40}>
                <button
                  onClick={() => void save(attachment.index)}
                  aria-label={`Save ${attachment.name}`}
                  className="inline-flex max-w-xs items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 text-sm hover:bg-accent"
                >
                  <Download className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                  <span className="truncate">{attachment.name}</span>
                  <span className="flex-shrink-0 text-xs text-muted-foreground">{formatSize(attachment.size)}</span>
                </button>
              </Tooltip>
              {unscannedSave?.emailId === email.id && unscannedSave.accountId === accountId && unscannedSave.index === attachment.index && <UnscannedAttachmentNotice />}
            </div>
          ))}
        </div>
      )}
      {saveError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{saveError}</p>}
    </>
  );
}
