import { useEffect } from 'react';

import { clearActionNotice, noticeMs, useActionNoticeStore } from '../store/action-notice';

/** The sentence `showActionNotice` asked for, at the bottom of the window. */
export function ActionNotice() {
  const notice = useActionNoticeStore((state) => state.notice);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(clearActionNotice, noticeMs(notice.text));
    return () => clearTimeout(timer);
  }, [notice]);

  // The live region is always there: a screen reader announces a change inside
  // one, not a region that appears together with its text.
  return (
    <div role="status" className="pointer-events-none fixed bottom-6 left-1/2 z-[210] -translate-x-1/2">
      {notice && (
        <p className="max-w-xl rounded-lg border border-border bg-card px-4 py-3 text-sm text-card-foreground shadow-2xl">{notice.text}</p>
      )}
    </div>
  );
}
