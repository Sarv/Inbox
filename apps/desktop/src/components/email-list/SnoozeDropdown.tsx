import { useState } from 'react';

import { EMPTY_SEND_LATER_DRAFT } from '../../hooks/useSendLaterDrafts';
import { snoozePresets, toEpochSeconds } from '../../utils/time-presets';
import { AnchoredMenu } from '../AnchoredMenu';
import { TimePickMenu } from '../TimePickMenu';

import type { SnoozeDropdownProps } from './types';

/** "Snooze until": the shared "when?" menu, the one of Send later, with the snooze presets. */
export function SnoozeDropdown({ emailId, isSnoozed, onSnooze, onBulkSnooze, onUnsnooze, onClose, align = 'right' }: SnoozeDropdownProps) {
  const [draft, setDraft] = useState(EMPTY_SEND_LATER_DRAFT);

  const snooze = (snoozeUntil: number) => {
    if (onBulkSnooze) onBulkSnooze(snoozeUntil);
    else if (onSnooze && emailId) onSnooze(emailId, snoozeUntil);
  };

  return (
    <AnchoredMenu
      label="Snooze until" onClose={onClose} width={288} height={draft.showCustom ? 400 : 320} edge={align}
      className="rounded-lg bg-popover text-popover-foreground py-1"
    >
      <TimePickMenu
        anchored
        heading="Snooze until"
        options={snoozePresets().map(({ label, sublabel, time }) => ({ label, sublabel, value: toEpochSeconds(time) }))}
        onPickOption={snooze}
        onPickCustom={snooze}
        onClose={onClose}
        draft={draft}
        onDraftChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
        dateLabel="Snooze date"
        timeLabel="Snooze time"
        confirmLabel="Snooze"
        footer={isSnoozed && emailId && onUnsnooze && (
          <>
            <div className="border-t border-border my-1" />
            <button
              onClick={() => {
                void onUnsnooze(emailId);
                onClose();
              }}
              className="w-full px-3 py-2 text-left hover:bg-accent text-sm text-red-600 dark:text-red-400"
            >
              Remove snooze
            </button>
          </>
        )}
      />
    </AnchoredMenu>
  );
}
