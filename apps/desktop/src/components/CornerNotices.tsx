import { ExtensionNotification } from './ExtensionNotification';
import { besidePanel } from './extensions/panel-inset';
import { SendNotices } from './SendNotices';
import { UndoDeleteToast } from './UndoDeleteToast';
import { UndoSendToast } from './UndoSendToast';

/**
 * Everything that comes up in the two lower corners of the window, in one column
 * each: a card drawn there by itself lay over another one, "This message was not
 * sent" under the card of an extension. Give a new one a place in here.
 */
export function CornerNotices() {
  return (
    <>
      <div className="beside-app-sidebar fixed bottom-6 z-[200] flex flex-col-reverse gap-2 empty:hidden">
        <UndoSendToast />
        <UndoDeleteToast />
      </div>
      {/* The notices come first: in a low window, where the column scrolls, they are what is seen. The room
          around the cards is for their shadows, and lets a click through to what is under it. */}
      <div
        className="pointer-events-none fixed bottom-0 z-[240] flex max-h-full flex-col items-end gap-2 overflow-y-auto p-4 empty:hidden *:pointer-events-auto *:shrink-0"
        style={{ right: `calc(${besidePanel('340px')} - 1rem)` }}
      >
        <SendNotices />
        <ExtensionNotification />
      </div>
    </>
  );
}
