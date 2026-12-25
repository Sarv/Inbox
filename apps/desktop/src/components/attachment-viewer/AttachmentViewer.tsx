import {
  ATTACHMENT_CONTENT_MISMATCH_MESSAGE,
  MAX_INLINE_TEXT_BYTES,
  attachmentViewerKind,
  isPreviewableAttachment,
  type AttachmentViewerKind,
} from '@sarvinbox/core/attachment-kind';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Loader2,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useGalleryNavigation } from '../../hooks/useGalleryNavigation';
import { decodeTextFile } from '../../utils/decode-text-file';
import { getFileIcon, getFileType } from '../email-detail/utils';
import { Tooltip } from '../Tooltip';


import { AttachmentDownloadStatus } from './AttachmentDownloadStatus';
import { useAttachmentActions, type AttachmentActions } from './useAttachmentActions';

/**
 * The in-app attachment viewer.
 *
 * Everything here waits for a host-prepared `sarv-attachment://` URL before
 * rendering any bytes. The main process scans selected files when the AV
 * extension is enabled and serves a `Content-Type` derived from the same allow-list
 * `attachmentViewerKind` consults. The element and the type are therefore always
 * two views of one decision — the renderer never picks an element for a file the
 * main process would refuse to serve inline.
 */

export interface ViewerAttachment {
  name: string;
  /** Bytes, or an already-formatted label — callers have both shapes today. */
  size?: number | string | null;
}

interface AttachmentViewerProps {
  emailId: string;
  accountId?: string;
  attachments: ViewerAttachment[];
  /** Index of the attachment to show first. */
  initialIndex: number;
  /** Shares attachment scan progress with the message strip that opened it. */
  actions?: AttachmentActions;
  /** Lease retained by the app-level transfer host; it owns release. */
  preparedUrl?: string;
  /** The transfer host asked for this file and main refused it: say why, do not ask again. */
  refused?: boolean;
  onMinimize?: () => void;
  onNavigate?: (index: number) => void;
  onRetryPreview?: () => void;
  onClose: () => void;
}

/** Human-readable size. Local (and tiny) because the core barrel's `formatBytes`
 *  is not renderer-importable — the barrel pulls Node-only transports.
 *  Exported so the chip strips render a size the same way the viewer header
 *  does; a second copy would drift on the first unit or rounding change. */
export function formatSize(size?: number | string | null): string {
  // Some callers already formatted it ("1.2 MB"), some pass raw bytes, and
  // legacy rows have no size at all and pass the literal 'Unknown'.
  if (typeof size === 'string') return size === 'Unknown' ? '' : size;
  const bytes = size;
  if (!bytes || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function AttachmentViewer({
  emailId,
  accountId,
  attachments,
  initialIndex,
  actions,
  preparedUrl,
  refused = false,
  onMinimize,
  onNavigate,
  onRetryPreview,
  onClose,
}: AttachmentViewerProps) {
  const { index, goTo } = useGalleryNavigation({
    count: attachments.length,
    initialIndex,
    onClose,
    onNavigate,
  });
  const localActions = useAttachmentActions();
  const { isBusy, getStatus, saveCopy, openInSystemApp, preparePreview, cancelDownload } = actions ?? localActions;

  const current = attachments[index];
  const filename = current?.name ?? '';
  const kind: AttachmentViewerKind = useMemo(() => attachmentViewerKind(filename), [filename]);
  const identity = JSON.stringify([accountId, emailId, filename]);
  const [preview, setPreview] = useState<{ identity: string; url: string }>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const url = preparedUrl || (preview?.identity === identity ? preview.url : '');

  useEffect(() => {
    setFailed(false);
    setPreview(undefined);
    if (!filename || kind === 'unsupported' || preparedUrl || refused) return;
    const controller = new AbortController();
    let releasedUrl: string | undefined;
    const release = (value: string) => {
      // The main process erases the retained clean bytes for this viewer lease.
      void window.electronAPI.emails.releaseAttachmentPreview(value).catch(() => {});
    };
    void preparePreview({ emailId, filename, accountId }, controller.signal).then((preparedUrl) => {
      if (!preparedUrl) return;
      if (controller.signal.aborted) {
        release(preparedUrl);
        return;
      }
      releasedUrl = preparedUrl;
      setPreview({ identity, url: preparedUrl });
    });
    return () => {
      controller.abort();
      if (releasedUrl) release(releasedUrl);
    };
  }, [preparePreview, emailId, filename, accountId, identity, kind, attempt, preparedUrl, refused]);

  if (!current) return null;

  const busy = isBusy(emailId, filename, accountId);
  // Main refused the preview (or an open) because the bytes are not the type
  // the name says: the file is download-only, so only "Save a copy" is offered.
  const status = getStatus(emailId, filename, accountId);
  const reason = status?.error;
  const mismatch = reason === ATTACHMENT_CONTENT_MISMATCH_MESSAGE;
  const retry = onRetryPreview ?? (() => setAttempt((value) => value + 1));
  const canOpenExternally = isPreviewableAttachment(filename) && !mismatch;
  const isPending = !mismatch && kind !== 'unsupported' && !url;
  // Said once: where the file would be, or else under its name.
  const headerStatus = status && reason && (mismatch || (isPending && !busy)) ? { ...status, error: undefined } : status;
  const saveCurrent = () => {
    onMinimize?.();
    void saveCopy({ emailId, filename, accountId });
  };
  const openCurrent = () => {
    onMinimize?.();
    void openInSystemApp({ emailId, filename, accountId });
  };

  // Portalled to <body>, out of whatever opened it. Drawn inline, a viewer
  // opened from a chat bubble's attachment pill sat INSIDE the bubble in the
  // DOM: a right-click on the previewed image counted as a right-click on the
  // message, and opened the message menu over the preview (taking focus, and
  // the Escape meant for the viewer). Out here the chat's "is this inside the
  // bubble?" check turns it away. It also frees the fixed overlay from any
  // ancestor's stacking context or containing block — a hovered chat row's
  // `z-index`, a card's transform.
  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex flex-col bg-black/70 p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Attachment: ${filename}`}
    >
      <div
        className="flex h-full w-full flex-col overflow-hidden rounded-lg border border-border bg-card shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center gap-3 border-b border-border px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium" title={filename}>
              {filename}
            </div>
            <div className="text-xs text-muted-foreground">
              {[getFileType(filename), formatSize(current.size)].filter(Boolean).join(' · ')}
              {attachments.length > 1 ? ` · ${index + 1} of ${attachments.length}` : ''}
            </div>
            <AttachmentDownloadStatus status={headerStatus} filename={filename} onCancel={() => { void cancelDownload(emailId, filename, accountId); }} />
          </div>

          {attachments.length > 1 && (
            <div className="flex items-center gap-1">
              <Tooltip content="Previous attachment" delayMs={40}>
                <button
                  onClick={() => goTo(index - 1)}
                  aria-label="Previous attachment"
                  className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
              </Tooltip>
              <Tooltip content="Next attachment" delayMs={40}>
                <button
                  onClick={() => goTo(index + 1)}
                  aria-label="Next attachment"
                  className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </Tooltip>
            </div>
          )}

          <Tooltip content="Save a copy" delayMs={40}>
            <button
              onClick={saveCurrent}
              disabled={busy}
              aria-label="Save a copy"
              className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
            </button>
          </Tooltip>

          {canOpenExternally && (
            <Tooltip content="Open in system app" delayMs={40}>
              <button
                onClick={openCurrent}
                disabled={busy}
                aria-label="Open in system app"
                className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <ExternalLink className="h-4 w-4" />
              </button>
            </Tooltip>
          )}

          {onMinimize && <Tooltip content="Keep reading email" delayMs={40}><button type="button" onClick={onMinimize} aria-label="Minimize attachment viewer" className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"><Minimize2 className="h-4 w-4" /></button></Tooltip>}
          <Tooltip content="Close" shortcut="Esc" delayMs={40}>
            <button
              onClick={onClose}
              aria-label="Close attachment viewer"
              className="rounded p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>

        <div className="flex-1 overflow-auto bg-muted/30">
          {mismatch ? (
            <UnsupportedCard
              filename={filename}
              failed={false}
              mismatch
              canOpenExternally={false}
              busy={busy}
              onSave={saveCurrent}
              onOpenExternally={openCurrent}
            />
          ) : isPending ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center" aria-label="Attachment preview pending">
              {busy ? <Loader2 className="h-6 w-6 animate-spin text-primary" /> : <button type="button" onClick={retry} className="rounded border border-border px-3 py-2 text-sm hover:bg-accent">Retry preview</button>}
              <p role={reason && !busy ? 'alert' : undefined} className="text-sm text-muted-foreground">{busy ? 'Preparing this attachment for viewing…' : reason ?? 'This attachment has not been opened.'}</p>
            </div>
          ) : failed || kind === 'unsupported' ? (
            <UnsupportedCard
              filename={filename}
              failed={failed}
              canOpenExternally={canOpenExternally}
              busy={busy}
              onSave={saveCurrent}
              onOpenExternally={openCurrent}
              onRetry={failed ? retry : undefined}
            />
          ) : (
            <AttachmentBody
              key={url}
              kind={kind}
              url={url}
              filename={filename}
              onError={() => setFailed(true)}
            />
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function AttachmentBody({
  kind,
  url,
  filename,
  onError,
}: {
  kind: AttachmentViewerKind;
  url: string;
  filename: string;
  onError: () => void;
}) {
  if (kind === 'pdf') return <PdfBody url={url} filename={filename} onError={onError} />;

  if (kind === 'image') return <ImageBody url={url} filename={filename} onError={onError} />;
  if (kind === 'text') return <TextBody url={url} />;

  if (kind === 'audio') {
    return (
      <div className="flex h-full items-center justify-center p-8">
        {/* Saves belong to the app's scan-aware control. The main-session
            download guard also enforces this for native/context-menu paths. */}
        <audio src={url} controls controlsList="nodownload" className="w-full max-w-xl" onError={onError} />
      </div>
    );
  }

  return (
    <div className="flex h-full items-center justify-center bg-black">
      <video src={url} controls controlsList="nodownload" className="max-h-full max-w-full" onError={onError} />
    </div>
  );
}

/** Covers an element while it decodes its already-prepared attachment bytes.
 *  `bg-card` prevents a half-rendered PDF from showing through the loading state. */
function PendingOverlay() {
  return (
    <div
      role="status"
      aria-label="Loading attachment"
      className="absolute inset-0 flex items-center justify-center bg-card"
    >
      <Loader2 className="h-6 w-6 animate-spin text-primary" />
    </div>
  );
}

function PdfBody({
  url,
  filename,
  onError,
}: {
  url: string;
  filename: string;
  onError: () => void;
}) {
  const [ready, setReady] = useState(false);

  return (
    <div className="relative h-full w-full">
      {/* Chromium's own PDF viewer, and it will not run inside a sandboxed
          frame: ANY `sandbox` attribute — `allow-scripts` included — fails the
          load with ERR_BLOCKED_BY_CLIENT and leaves the panel blank, because the
          internal viewer is an extension that needs an origin of its own.
          Verified on a real 499 KB PDF: sandboxed frames were refused, the plain
          frame rendered.

          What contains this frame is the RESPONSE, not the attribute. The
          protocol handler derives `Content-Type` from the sanitized extension
          alone (never the sender's declared type) and sends
          `X-Content-Type-Options: nosniff`, so a `.pdf` that actually carries
          HTML is still handed to the PDF plugin instead of being parsed as a
          document — this frame cannot become a script-executing one. Only the
          `pdf` kind reaches here; every other kind renders through
          <img>/<pre>/<audio>/<video>, never a frame.

          Hide Chromium's toolbar so the app's scan-aware Save control is the
          visible download path. The main-session guard enforces native saves;
          this display parameter alone is not a security boundary. */}
      <iframe
        src={`${url}#toolbar=0`}
        title={filename}
        referrerPolicy="no-referrer"
        className="h-full w-full border-0 bg-white"
        onLoad={() => setReady(true)}
        onError={onError}
      />
      {!ready && <PendingOverlay />}
    </div>
  );
}

function ImageBody({
  url,
  filename,
  onError,
}: {
  url: string;
  filename: string;
  onError: () => void;
}) {
  const [actualSize, setActualSize] = useState(false);
  const [ready, setReady] = useState(false);
  return (
    <div className="relative flex h-full overflow-auto p-4">
      <Tooltip content={actualSize ? 'Fit to window' : 'Actual size'} delayMs={40}>
        <button
          onClick={() => setActualSize((prev) => !prev)}
          aria-label={actualSize ? 'Fit to window' : 'Actual size'}
          className="absolute right-3 top-3 z-10 rounded bg-background/80 p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {actualSize ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
        </button>
      </Tooltip>
      {/* <img> and not <object>/<iframe>: an SVG rendered through <img> cannot
          run its embedded scripts. The classifier calls SVG an image precisely
          because this element is the one that renders it. */}
      <img
        src={url}
        alt={filename}
        onLoad={() => setReady(true)}
        onError={onError}
        // Centred by its margins: a centring container pushes what does not fit
        // past its top and left edge, where no scrolling reaches it.
        className={`m-auto ${actualSize ? 'max-w-none' : 'max-h-full max-w-full object-contain'}`}
      />
      {!ready && <PendingOverlay />}
    </div>
  );
}

function TextBody({ url }: { url: string }) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; text: string; truncated: boolean }
    | { status: 'error'; reason: string }
  >({ status: 'loading' });
  // Guards against a slow fetch resolving after the user moved to the next
  // attachment and writing the wrong file's text into the panel.
  const requestedUrl = useRef(url);

  useEffect(() => {
    requestedUrl.current = url;
    setState({ status: 'loading' });
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        // Text is the one kind read whole rather than streamed, so it is the one
        // kind that needs a size cap: an unbounded read puts the entire file in a
        // JS string on the renderer's main thread.
        const buffer = await response.arrayBuffer();
        const truncated = buffer.byteLength > MAX_INLINE_TEXT_BYTES;
        const slice = truncated ? buffer.slice(0, MAX_INLINE_TEXT_BYTES) : buffer;
        const text = decodeTextFile(slice, truncated);
        if (!cancelled && requestedUrl.current === url) {
          setState({ status: 'ready', text, truncated });
        }
      } catch (error) {
        // Carry the reason, don't swallow it. Text is the only kind fetched by
        // script rather than loaded by an element, so it is the only one whose
        // failure has no browser-visible trace — a bare "could not be read"
        // left a real CORS refusal indistinguishable from a missing file.
        const reason = error instanceof Error ? error.message : String(error);
        if (!cancelled && requestedUrl.current === url) setState({ status: 'error', reason });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (state.status === 'loading') {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 p-8 text-sm text-muted-foreground">
        <span>This file could not be read.</span>
        <span className="font-mono text-xs opacity-70">{state.reason}</span>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto p-4">
      {state.truncated && (
        <div className="mb-3 rounded border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
          Showing the first {Math.round(MAX_INLINE_TEXT_BYTES / (1024 * 1024))} MB. Save a copy to
          read the whole file.
        </div>
      )}
      {/* Rendered as a text node, never as markup: React escapes it, so a text
          attachment containing HTML is shown, not executed. */}
      <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
        {state.text}
      </pre>
    </div>
  );
}

function UnsupportedCard({
  filename,
  failed,
  mismatch = false,
  canOpenExternally,
  busy,
  onSave,
  onOpenExternally,
  onRetry,
}: {
  filename: string;
  failed: boolean;
  /** The bytes are not the type the name says: say so, and offer saving only. */
  mismatch?: boolean;
  canOpenExternally: boolean;
  busy: boolean;
  onSave: () => void;
  onOpenExternally: () => void;
  onRetry?: () => void;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="rounded-lg bg-muted/50 p-4">{getFileIcon(filename)}</div>
      <div role={mismatch ? 'alert' : undefined} className="max-w-sm text-sm text-muted-foreground">
        {mismatch
          ? ATTACHMENT_CONTENT_MISMATCH_MESSAGE
          : <>
            {failed
              ? 'This file could not be shown in Sarv Inbox.'
              : `Sarv Inbox cannot show ${getFileType(filename)} files.`}
            {canOpenExternally
              ? ' Open it in an app on your computer, or save a copy.'
              : ' Save a copy to open it yourself.'}
          </>}
      </div>
      <div className="flex items-center gap-2">
        {onRetry && <button type="button" onClick={onRetry} disabled={busy} className="rounded border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-50">Retry preview</button>}
        <button
          onClick={onSave}
          disabled={busy}
          className="flex items-center gap-1.5 rounded border border-border px-3 py-1.5 text-xs transition-colors hover:bg-accent disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
          <span>Save a copy</span>
        </button>
        {canOpenExternally && (
          <button
            onClick={onOpenExternally}
            disabled={busy}
            className="flex items-center gap-1.5 rounded border border-border px-3 py-1.5 text-xs transition-colors hover:bg-accent disabled:opacity-50"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            <span>Open in system app</span>
          </button>
        )}
      </div>
    </div>
  );
}
