import { X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import {
  findShortcut,
  getEffectiveGotoShortcuts,
  getEffectiveShortcuts,
  getShortcutHint,
  getShortcutHints,
  gotoKeyHints,
  type ShortcutCategory,
} from '../config/keyboard-shortcuts';

import { ActionNotice } from './ActionNotice';
import { Tooltip } from './Tooltip';

/**
 * The two things a shortcut can show, both always mounted at the app's root:
 * the `?` window, and the sentence that says why a key or button did nothing.
 */
export function ShortcutsHelpModal() {
  return (
    <>
      <ShortcutsWindow />
      <ActionNotice />
    </>
  );
}

/** The keys of one row, any of which does it. */
function KeyList({ keys }: { keys: string[] }) {
  return (
    <div className="flex items-center gap-1">
      {keys.map((key, i) => (
        <span key={key}>
          {i > 0 && <span className="text-xs text-muted-foreground mx-1">or</span>}
          <kbd className="inline-flex items-center px-2 py-0.5 text-xs font-mono bg-muted border border-border rounded">
            {key}
          </kbd>
        </span>
      ))}
    </div>
  );
}

function ShortcutsWindow() {
  const [isOpen, setIsOpen] = useState(false);
  const titleId = useId();

  useEffect(() => {
    const handleOpen = () => setIsOpen(true);
    document.addEventListener('sarvinbox:shortcuts-help', handleOpen);
    return () => document.removeEventListener('sarvinbox:shortcuts-help', handleOpen);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      // The key that opened it closes it. Held down, it does so once.
      const closes = e.key === 'Escape'
        || (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && findShortcut(e)?.action === 'SHORTCUTS_HELP');
      if (closes) {
        e.preventDefault();
        e.stopPropagation();
        setIsOpen(false);
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen]);

  if (!isOpen) return null;

  // Group shortcuts by category. The user's own keys, read each time it opens.
  const categories: ShortcutCategory[] = ['Navigation', 'Actions', 'Compose'];
  const effective = getEffectiveShortcuts();
  const grouped = categories.map(cat => ({
    category: cat,
    // One whose key the user gave to something else has none to show.
    shortcuts: effective.filter(s => s.category === cat && s.keys.length > 0),
  }));

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-[200]"
      onClick={() => setIsOpen(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-card border border-border rounded-lg shadow-xl w-[600px] max-h-[80vh] flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border">
          <h2 id={titleId} className="text-lg font-semibold">Keyboard Shortcuts</h2>
          <Tooltip content="Close" shortcut="Esc" delayMs={40}>
            <button
              onClick={() => setIsOpen(false)}
              aria-label="Close"
              className="p-1.5 hover:bg-accent rounded-md transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>

        {/* Body */}
        <div className="overflow-y-auto px-6 py-4 space-y-6">
          {grouped.map(({ category, shortcuts }) => (
            <div key={category}>
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider mb-2">
                {category}
              </h3>
              <div className="space-y-1">
                {shortcuts.map(s => (
                  <div
                    key={s.action}
                    className="flex items-center justify-between py-1.5"
                  >
                    <span className="text-sm">{s.description}</span>
                    <KeyList keys={getShortcutHints(s.action)} />
                  </div>
                ))}
              </div>
            </div>
          ))}

          {/* Compose window shortcuts */}
          <div>
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider mb-2">
              Compose Window
            </h3>
            <div className="space-y-1">
              {[
                { keys: ['\u2318/Ctrl', 'Enter'], description: 'Send message', join: '+' },
                { keys: ['\u2318/Ctrl', 'Shift', 'C'], description: 'Add CC recipients', join: '+' },
                { keys: ['\u2318/Ctrl', 'Shift', 'B'], description: 'Add BCC recipients', join: '+' },
                { keys: ['Esc'], description: 'Close compose (asks to save)' },
              ].map((s, idx) => (
                <div key={idx} className="flex items-center justify-between py-1.5">
                  <span className="text-sm">{s.description}</span>
                  <div className="flex items-center">
                    {s.keys.map((key, i) => (
                      <span key={i}>
                        {i > 0 && (
                          <span className="text-xs text-muted-foreground mx-0.5">
                            {s.join || ''}
                          </span>
                        )}
                        <kbd className="inline-flex items-center px-2 py-0.5 text-xs font-mono bg-muted border border-border rounded">
                          {key}
                        </kbd>
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Go-to shortcuts */}
          <div>
            <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider mb-2">
              Go To
            </h3>
            <div className="space-y-1">
              {getEffectiveGotoShortcuts().map(s => (
                <div
                  key={s.target}
                  className="flex items-center justify-between py-1.5"
                >
                  <span className="text-sm">{s.description}</span>
                  <KeyList keys={s.keys.flatMap(key => gotoKeyHints(key, effective))} />
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-border text-xs text-muted-foreground">
          Press <kbd className="px-1.5 py-0.5 bg-muted border border-border rounded font-mono">{getShortcutHint('SHORTCUTS_HELP')}</kbd> to open or close this window
          {' \u00b7 '}
          Customize in Settings &rarr; Keyboard Shortcuts
        </div>
      </div>
    </div>
  );
}
