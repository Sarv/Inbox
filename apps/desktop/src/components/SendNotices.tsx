import { X } from 'lucide-react';
import { useEffect } from 'react';

import { useEmailStore } from '../store/email-store';
import { closeSendNotice, SEND_NOTICE_MS, useSendNoticeStore, type SendNotice } from '../store/send-notice';

import { Tooltip } from './Tooltip';

function SendNoticeCard({ notice }: { notice: SendNotice }) {
  const showOutbox = useEmailStore(s => s.showOutbox);
  const goToOutbox = () => {
    closeSendNotice(notice.id);
    showOutbox();
    // From the calendar, the settings or any other page too.
    document.dispatchEvent(new CustomEvent('sarvinbox:open-mail'));
  };

  useEffect(() => {
    if (notice.problem) return;
    const timer = setTimeout(() => closeSendNotice(notice.id), SEND_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <div
      role={notice.problem ? 'alert' : 'status'}
      className={`flex w-[340px] max-w-[calc(100vw-2rem)] items-start gap-3 rounded-lg border bg-card px-4 py-3 text-sm text-card-foreground shadow-2xl ${notice.problem ? 'border-destructive/50' : 'border-border'}`}
    >
      <p className="min-w-0 flex-1 break-words">{notice.text}</p>
      {notice.outbox && (
        <button
          type="button"
          onClick={goToOutbox}
          className="shrink-0 rounded bg-primary/10 px-3 py-1 font-medium text-primary transition-colors hover:bg-primary/20"
        >
          Outbox
        </button>
      )}
      <Tooltip content="Close" delayMs={40}>
        <button
          type="button"
          onClick={() => closeSendNotice(notice.id)}
          aria-label="Close this notice"
          className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </Tooltip>
    </div>
  );
}

/** What became of the messages sent before. Placed by CornerNotices. */
export function SendNotices() {
  const notices = useSendNoticeStore(s => s.notices);

  if (notices.length === 0) return null;

  return (
    // By themselves they stay clear of a composer's bottom row, where Send is.
    <div className="flex flex-col items-end gap-2 last:mb-16">
      {notices.map((notice) => <SendNoticeCard key={notice.id} notice={notice} />)}
    </div>
  );
}
