import type { ReactNode } from 'react';

import { useEmailStore } from '../store/email-store';

import './split-view.css';

/**
 * The list with the open mail beside it. In a window too narrow for both it shows
 * the one that is needed (split-view.css), so the reader is told apart from its
 * empty place by whether a mail is open.
 */
export function SplitView({ list, reader }: { list: ReactNode; reader: ReactNode }) {
  const isReading = useEmailStore((state) => !!state.selectedEmailId);
  return (
    <div className="split-view flex flex-1 min-w-0 overflow-hidden" data-reading={isReading || undefined}>
      {list}
      <div className="split-reader flex h-full overflow-hidden">{reader}</div>
    </div>
  );
}
