import { ATTACHMENT_CONTENT_MISMATCH_MESSAGE, attachmentViewerKind } from '@sarvinbox/core/attachment-kind';
import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useGalleryNavigation } from '../../hooks/useGalleryNavigation';
import { NO_APP_TO_OPEN_MESSAGE } from '../../utils/attachment-open-failures';

import { AttachmentActionsContext } from './attachment-actions-context';
import type { AttachmentTransfer } from './attachment-transfer-types';
import { AttachmentTransferPopup } from './AttachmentTransferPopup';
import { AttachmentViewer } from './AttachmentViewer';
import { attachmentKey, useAttachmentController, type AttachmentPreviewRequest, type AttachmentTarget } from './useAttachmentActions';

interface PreviewRequest {
  id: number;
  key: string;
  request: AttachmentPreviewRequest;
  controller: AbortController;
  autoOpen: boolean;
  url?: string;
  preparedAt?: number;
  /** Asked for inside the viewer (the next file, a retry), not from the mail. */
  fromViewer: boolean;
  /** Main would not prepare this file. Its viewer says why. */
  refused?: boolean;
}

// Host leases last five minutes. Re-open conservatively before that boundary.
const REOPEN_PREVIEW_AFTER_MS = 4 * 60_000;

/**
 * While the next file is prepared the viewer is off the screen. Its keys stay
 * with it: an arrow pressed twice goes two files on, not to another mail.
 */
function PagingKeys({ request, onClose, onNavigate }: { request: AttachmentPreviewRequest; onClose: () => void; onNavigate: (index: number) => void }) {
  useGalleryNavigation({ count: request.attachments.length, initialIndex: request.initialIndex, onClose, onNavigate, leaveTyping: true });
  return null;
}

/** Owns transfers and clean preview leases independently of the currently open mail. */
export function AttachmentTransferProvider({ children, resolveAccountId }: { children: ReactNode; resolveAccountId?: (emailId: string) => string | undefined }) {
  const resolveTarget = useCallback((target: AttachmentTarget) => ({ ...target,
    accountId: target.accountId ?? resolveAccountId?.(target.emailId) }), [resolveAccountId]);
  const controller = useAttachmentController(resolveTarget);
  const { preparePreview } = controller;
  const sequence = useRef(0);
  const pending = useRef<PreviewRequest | undefined>(undefined);
  const [preview, setPreview] = useState<PreviewRequest>();
  const [expanded, setExpanded] = useState(false);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const release = useCallback((url?: string) => {
    if (url) void window.electronAPI.emails.releaseAttachmentPreview(url).catch(() => {});
  }, []);

  const closePreview = useCallback(() => {
    const current = pending.current;
    pending.current = undefined;
    current?.controller.abort();
    release(current?.url);
    setPreview(undefined);
    setExpanded(false);
  }, [release]);

  useEffect(() => () => {
    const current = pending.current;
    pending.current = undefined;
    current?.controller.abort();
    release(current?.url);
  }, [release]);

  const requestPreview = useCallback((request: AttachmentPreviewRequest, fromViewer = false) => {
    const attachment = request.attachments[request.initialIndex];
    if (!attachment) return;
    request = { ...request, accountId: resolveTarget({ emailId: request.emailId, accountId: request.accountId, filename: attachment.name }).accountId };
    const key = attachmentKey(request.emailId, attachment.name, request.accountId);
    const previous = pending.current;
    const leaseCurrent = previous?.url && previous.preparedAt !== undefined && Date.now() - previous.preparedAt < REOPEN_PREVIEW_AFTER_MS;
    if (previous?.key === key && !previous.controller.signal.aborted && !previous.refused && (!previous.url || leaseCurrent)) {
      previous.autoOpen = true;
      if (previous.url || attachmentViewerKind(attachment.name) === 'unsupported') setExpanded(true);
      // Restore this request's notification without reviving dismissed history.
      const transfer = controller.transfers.find(item => item.key === key && item.operation === 'preview' &&
        item.status === (previous.url ? 'ready' : 'active'));
      if (transfer) setDismissed(dismissed => {
        const next = new Set(dismissed);
        next.delete(transfer.id);
        return next;
      });
      return;
    }
    previous?.controller.abort();
    release(previous?.url);
    const current: PreviewRequest = { id: ++sequence.current, key, request,
      controller: new AbortController(), autoOpen: true, fromViewer };
    pending.current = current;
    setPreview(current);
    setExpanded(false);
    if (attachmentViewerKind(attachment.name) === 'unsupported') {
      setExpanded(true);
      return;
    }
    void preparePreview({ emailId: request.emailId, accountId: request.accountId, filename: attachment.name }, current.controller.signal).then(url => {
      if (!url) {
        if (pending.current !== current) return;
        // Paging reached a file that is refused: the reader is looking at files,
        // so the viewer comes back with the reason and with Next and Previous.
        // Opened from the mail, the panel beside the mail says why instead.
        const inViewer = current.fromViewer && current.autoOpen;
        current.refused = true;
        if (!inViewer) pending.current = undefined;
        setPreview(inViewer ? { ...current } : undefined);
        setExpanded(inViewer);
        return;
      }
      if (pending.current !== current || current.controller.signal.aborted) { release(url); return; }
      current.url = url;
      current.preparedAt = Date.now();
      setPreview({ ...current });
      setExpanded(current.autoOpen);
    });
  }, [controller.transfers, preparePreview, release, resolveTarget]);

  const actions = useMemo(() => ({ ...controller, requestPreview: (request: AttachmentPreviewRequest) => requestPreview(request) }), [controller, requestPreview]);
  // One file is previewed at a time, so only the newest preview is news: the
  // rows of the files before it lay over the mail until each was dismissed.
  const newestPreview = controller.transfers.find(item => item.operation === 'preview');
  const minimize = useCallback(() => {
    if (pending.current) pending.current.autoOpen = false;
    setPreview(held => held && { ...held, autoOpen: false });
    setExpanded(false);
  }, []);
  // Closing the viewer ends every preview, not only the last file's: that one
  // may have no row of its own (no viewer for a .zip), and then the panel came
  // back with the file seen before it.
  const finishPreview = () => {
    setDismissed(previous => {
      const next = new Set(previous);
      for (const item of controller.transfers) {
        if (item.operation === 'preview' && (item.status !== 'active' || item.cancelling)) next.add(item.id);
      }
      return next;
    });
    closePreview();
  };
  const dismiss = (id: string) => {
    const item = controller.transfers.find(transfer => transfer.id === id);
    if (item?.operation === 'preview' && item.key === pending.current?.key) {
      pending.current.autoOpen = false;
      if (item.status !== 'active') closePreview();
    }
    setDismissed(previous => new Set(previous).add(id));
  };
  const viewTransfer = (item: AttachmentTransfer) => {
    const held = pending.current;
    if (held?.key === item.key && held.url && held.preparedAt !== undefined && Date.now() - held.preparedAt < REOPEN_PREVIEW_AFTER_MS) {
      held.autoOpen = true;
      setExpanded(true);
    } else requestPreview({ emailId: item.emailId, accountId: item.accountId,
      attachments: [{ name: item.filename }], initialIndex: 0 });
  };
  const savedAction = async (id: string, action: 'open' | 'reveal') => {
    const item = controller.transfers.find(transfer => transfer.id === id);
    if (!item?.savedFileId || (action === 'open' && !item.canOpenSavedFile)) return;
    try {
      const result = await (action === 'open' ? window.electronAPI.emails.openSavedAttachment(item.savedFileId)
        : window.electronAPI.emails.revealSavedAttachment(item.savedFileId));
      if (!result.success) {
        // Refused because the file is not the type its name says (told by
        // its code, never its words): say that, rather than that it is gone.
        if (result.code === FAILURE_CODES.ATTACHMENT_CONTENT_MISMATCH) {
          controller.updateTransfer(id, { error: ATTACHMENT_CONTENT_MISMATCH_MESSAGE, canOpenSavedFile: false });
          return;
        }
        // The file is there, but no app on this computer opens it: say that
        // (main's sentence), not that it is gone and must be downloaded again.
        if (action === 'open' && result.error === NO_APP_TO_OPEN_MESSAGE) {
          controller.updateTransfer(id, { error: NO_APP_TO_OPEN_MESSAGE });
          return;
        }
        throw new Error('Saved file unavailable');
      }
      controller.updateTransfer(id, { error: undefined });
    } catch {
      controller.updateTransfer(id, { error: 'This saved file is no longer available. Download it again.' });
    }
  };
  const saveCopyOf = (id: string) => {
    const item = controller.transfers.find(transfer => transfer.id === id);
    if (!item) return;
    setDismissed(previous => new Set(previous).add(item.id));
    void controller.saveCopy({ emailId: item.emailId, filename: item.filename, accountId: item.accountId });
  };
  const retry = (item: AttachmentTransfer) => {
    const target = { emailId: item.emailId, filename: item.filename, accountId: item.accountId };
    setDismissed(previous => new Set(previous).add(item.id));
    if (item.operation === 'preview') viewTransfer(item);
    else if (item.operation === 'save') void controller.saveCopy(target);
    else void controller.openInSystemApp(target);
  };

  return <AttachmentActionsContext.Provider value={actions}>
    {children}
    <AttachmentTransferPopup transfers={controller.transfers.filter(item => !dismissed.has(item.id) && (item.operation !== 'preview' || item === newestPreview))}
      onCancel={id => {
        const item = controller.transfers.find(transfer => transfer.id === id);
        if (!item) return;
        if (item.key === pending.current?.key) closePreview();
        void controller.cancelDownload(item.emailId, item.filename, item.accountId);
      }}
      onDismiss={dismiss} onMinimize={minimize}
      onPreview={id => { const item = controller.transfers.find(transfer => transfer.id === id); if (item) viewTransfer(item); }}
      onRetry={id => { const item = controller.transfers.find(transfer => transfer.id === id); if (item) retry(item); }}
      onSaveCopy={saveCopyOf}
      onOpenFile={id => { void savedAction(id, 'open'); }} onShowFolder={id => { void savedAction(id, 'reveal'); }} />
    {preview && expanded && <AttachmentViewer key={preview.id} emailId={preview.request.emailId}
      accountId={preview.request.accountId} attachments={preview.request.attachments} initialIndex={preview.request.initialIndex}
      actions={actions} preparedUrl={preview.url} refused={preview.refused} onClose={finishPreview} onMinimize={minimize}
      onRetryPreview={() => { const request = preview.request; closePreview(); requestPreview(request, true); }}
      onNavigate={index => requestPreview({ ...preview.request, initialIndex: index }, true)} />}
    {preview && !expanded && preview.fromViewer && preview.autoOpen && !preview.url && <PagingKeys key={preview.id} request={preview.request}
      onClose={closePreview} onNavigate={index => requestPreview({ ...preview.request, initialIndex: index }, true)} />}
  </AttachmentActionsContext.Provider>;
}
