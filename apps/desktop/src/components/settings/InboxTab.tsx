import { ChevronRight } from 'lucide-react';
import { useRef, useState } from 'react';

import { type InboxType, type SectionFilter, type InboxSection, DEFAULT_SECTIONS, SECTION_FILTER_LABELS } from '../../config/inbox-types';
import { useClickAway } from '../../hooks/useClickAway';
import { useEscapeToClose } from '../../hooks/useEscapeToClose';
import { isSignatureDetectionEnabled, saveHideSignatures } from '../../services/ai-service';
import { sectionPreviewSize } from '../../store/inbox-scope';
import { canSortByPriority, saveInboxOrder, useInboxOrder, type InboxOrder } from '../../utils/inbox-order';

import type { SettingsTabProps, UpdateSettings } from './types';

interface InboxTabProps extends SettingsTabProps {
  updateSettings: UpdateSettings;
}

/** The inbox types, each with what it does, in the order the list offers them. */
const INBOX_TYPES: { type: InboxType; label: string; help: string }[] = [
  { type: 'default', label: 'Default', help: 'All emails in a single list, in the order chosen under Sort by.' },
  { type: 'important_first', label: 'Important first', help: 'Important emails at the top, then everything else.' },
  { type: 'unread_first', label: 'Unread first', help: 'Unread emails at the top, then everything else.' },
  { type: 'priority_first', label: 'Priority Inbox', help: 'Up to 4 sections that you choose, for example Important and unread, Starred, and Everything else.' },
];

/** The same sizes as the menu on a section in the list. There is no "all": the rest is one click away. */
const SECTION_SIZES = [5, 10, 25, 50];

export function InboxTab({ settings, updateSetting, updateSettings }: InboxTabProps) {
  const [expandedSectionOptions, setExpandedSectionOptions] = useState<string | null>(null);
  // Around the open menu and its button: a press on the button is its own, not one beside the menu.
  const openOptions = useRef<HTMLDivElement>(null);
  useClickAway(openOptions, expandedSectionOptions !== null, () => setExpandedSectionOptions(null));
  useEscapeToClose(expandedSectionOptions !== null, () => setExpandedSectionOptions(null));
  const [hideSignatures, setHideSignatures] = useState(isSignatureDetectionEnabled);
  const order = useInboxOrder();
  const priorityAvailable = canSortByPriority();

  const handleHideSignaturesChange = (next: boolean) => {
    saveHideSignatures(next);
    setHideSignatures(next);
  };

  // Get current sections (use saved or default based on inbox type)
  const getCurrentSections = (): InboxSection[] => {
    if (settings.inboxType === 'default') return [];
    if (settings.inboxSections && settings.inboxSections.length > 0) {
      return settings.inboxSections;
    }
    return DEFAULT_SECTIONS[settings.inboxType] || [];
  };

  const currentSections = getCurrentSections();

  // A new type shows its own sections: the ones the user arranged for it
  // before, else the ones it comes with. The sections of the type they leave are
  // kept for when they come back. One step, so the list is loaded again once.
  const handleInboxTypeChange = (newType: InboxType) => {
    const kept = { ...settings.inboxSectionsByType, ...(settings.inboxType === 'default' ? {} : { [settings.inboxType]: currentSections }) };
    updateSettings({
      inboxType: newType,
      inboxSections: newType === 'default' ? [] : (kept[newType] ?? DEFAULT_SECTIONS[newType] ?? []),
      inboxSectionsByType: kept,
    });
  };

  // Handle section filter change
  const handleSectionFilterChange = (sectionId: string, newFilter: SectionFilter) => {
    const updated = currentSections.map(s =>
      s.id === sectionId ? { ...s, filter: newFilter } : s
    );
    updateSetting('inboxSections', updated);
  };

  // Handle section option change
  const handleSectionOptionChange = (sectionId: string, option: 'maxItems' | 'hideWhenEmpty', value: number | boolean) => {
    const updated = currentSections.map(s =>
      s.id === sectionId ? { ...s, [option]: value } : s
    );
    updateSetting('inboxSections', updated);
  };

  // Add a new section (max 4)
  const addSection = () => {
    if (currentSections.length >= 4) return;
    const newSection: InboxSection = {
      id: `section-${Date.now()}`,
      filter: 'unread',
      maxItems: 0,
      hideWhenEmpty: true,
    };
    updateSetting('inboxSections', [...currentSections, newSection]);
  };

  // Remove a section
  const removeSection = (sectionId: string) => {
    if (currentSections.length <= 1) return;
    updateSetting('inboxSections', currentSections.filter(s => s.id !== sectionId));
  };

  return (
    <div className="w-full min-w-0 space-y-6">
      {/* Inbox Type */}
      <div className="border-b border-border pb-6">
        <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">
          Inbox Type
        </h3>

        <div className="flex items-center justify-between py-3">
          <div>
            <div className="font-medium">Inbox type</div>
            <div className="text-sm text-muted-foreground">
              Choose how emails are organized in your inbox
            </div>
          </div>
          <select
            aria-label="Inbox type"
            value={settings.inboxType}
            onChange={(e) => handleInboxTypeChange(e.target.value as InboxType)}
            className="px-3 py-1.5 bg-background border border-border rounded text-sm min-w-[180px]"
          >
            {INBOX_TYPES.map(({ type, label }) => <option key={type} value={type}>{label}</option>)}
          </select>
        </div>
        <ul className="space-y-1 pb-3 text-sm text-muted-foreground">
          {INBOX_TYPES.map(({ type, label, help }) => (
            <li key={type}><span className="font-medium text-foreground">{label}:</span> {help}</li>
          ))}
        </ul>

        <div className="flex items-center justify-between gap-4 py-3">
          <div>
            <label htmlFor="inbox-sort-order" className="font-medium">Sort by</label>
            <div className="text-sm text-muted-foreground">
              {priorityAvailable
                ? 'Newest shows the latest email first. Priority puts email that AI Assist scores higher first.'
                : 'Newest shows the latest email first. Priority needs AI Assist, which is off (AI, Email Agent).'}
            </div>
          </div>
          <select
            id="inbox-sort-order"
            value={order}
            onChange={(e) => saveInboxOrder(e.target.value as InboxOrder)}
            className="px-3 py-1.5 bg-background border border-border rounded text-sm min-w-[180px]"
          >
            <option value="newest">Newest</option>
            <option value="priority" disabled={!priorityAvailable}>Priority</option>
          </select>
        </div>
      </div>

      {/* Reading */}
      <div className="border-b border-border pb-6">
        <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">
          Reading
        </h3>
        <label className="flex items-start gap-3 cursor-pointer py-2">
          <input
            type="checkbox"
            checked={hideSignatures}
            onChange={(e) => handleHideSignaturesChange(e.target.checked)}
            className="w-4 h-4 mt-0.5 rounded"
          />
          <div>
            <div className="font-medium">Hide signatures in messages</div>
            <div className="text-sm text-muted-foreground">
              Signatures are folded away in List view on this computer. "Show signature" under a message brings one back. Chat view leaves them out by itself.
            </div>
          </div>
        </label>
      </div>

      {/* Inbox Sections (shown for non-default types) */}
      {settings.inboxType !== 'default' && currentSections.length > 0 && (
        <div className="border-b border-border pb-6">
          <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">
            Inbox Sections
          </h3>

          <div className="space-y-3">
            {currentSections.map((section, index) => (
              <div key={section.id} className="flex items-center gap-3 py-2 group">
                <span className="text-sm text-muted-foreground w-6">{index + 1}.</span>
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{SECTION_FILTER_LABELS[section.filter]}</span>
                  </div>
                </div>
                <div className="relative" ref={expandedSectionOptions === section.id ? openOptions : undefined}>
                  <button
                    onClick={() => setExpandedSectionOptions(
                      expandedSectionOptions === section.id ? null : section.id
                    )}
                    aria-haspopup="dialog"
                    aria-expanded={expandedSectionOptions === section.id}
                    aria-label={`Options for ${SECTION_FILTER_LABELS[section.filter]}`}
                    className="px-3 py-1 text-sm border border-border rounded hover:bg-accent transition-colors"
                  >
                    Options ▾
                  </button>

                  {/* Options Dropdown */}
                  {expandedSectionOptions === section.id && (
                    <div role="dialog" aria-label={`Options for ${SECTION_FILTER_LABELS[section.filter]}`} className="absolute right-0 top-full mt-1 w-72 bg-card border border-border rounded-lg shadow-xl z-50 p-4 space-y-4">
                      {/* Section Filter */}
                      <div>
                        <label htmlFor={`${section.id}-show`} className="block text-sm font-medium mb-2">Show</label>
                        <select
                          id={`${section.id}-show`}
                          value={section.filter}
                          onChange={(e) => handleSectionFilterChange(section.id, e.target.value as SectionFilter)}
                          className="w-full px-3 py-1.5 bg-background border border-border rounded text-sm"
                        >
                          <option value="important_unread">Important and unread</option>
                          <option value="important">Important</option>
                          <option value="unread">Unread</option>
                          <option value="starred">Starred</option>
                          <option value="everything_else">Everything else</option>
                        </select>
                      </div>

                      {/* Max Items */}
                      <div>
                        <label htmlFor={`${section.id}-size`} className="block text-sm font-medium mb-2">Show up to</label>
                        <select
                          id={`${section.id}-size`}
                          value={sectionPreviewSize(section)}
                          onChange={(e) => handleSectionOptionChange(section.id, 'maxItems', Number(e.target.value))}
                          className="w-full px-3 py-1.5 bg-background border border-border rounded text-sm"
                        >
                          {SECTION_SIZES.map((size) => <option key={size} value={size}>{size} conversations</option>)}
                        </select>
                      </div>

                      {/* Hide When Empty */}
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={section.hideWhenEmpty}
                          onChange={(e) => handleSectionOptionChange(section.id, 'hideWhenEmpty', e.target.checked)}
                          className="w-4 h-4 rounded"
                        />
                        <span className="text-sm">Hide section when empty</span>
                      </label>

                      {/* Remove Section */}
                      {currentSections.length > 1 && section.filter !== 'everything_else' && (
                        <button
                          onClick={() => {
                            removeSection(section.id);
                            setExpandedSectionOptions(null);
                          }}
                          className="w-full px-3 py-1.5 text-sm text-destructive border border-destructive/30 rounded hover:bg-destructive/10 transition-colors"
                        >
                          Remove section
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ))}

            {/* Add Section Button */}
            {currentSections.length < 4 && (
              <button
                onClick={addSection}
                className="text-sm text-primary hover:underline mt-2"
              >
                + Add another section
              </button>
            )}
          </div>

          <p className="text-sm text-muted-foreground mt-4">
            An email appears in the first section it fits. Use Options to choose what a section shows. The rest of a section is one click away in the list.
          </p>
        </div>
      )}

      {/* Importance Markers */}
      <div className="border-b border-border pb-6">
        <h3 className="text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider">
          Importance Markers
        </h3>

        <div className="space-y-3">
          <label className="flex items-start gap-3 cursor-pointer py-2">
            <input
              type="radio"
              checked={settings.showImportanceMarkers}
              onChange={() => updateSetting('showImportanceMarkers', true)}
              className="w-4 h-4 mt-0.5"
            />
            <div>
              <div className="font-medium">Show markers</div>
              <div className="text-sm text-muted-foreground">
                Show a yellow arrow (<ChevronRight aria-hidden className="inline h-4 w-4 text-yellow-500 fill-yellow-500" />) beside important messages
              </div>
            </div>
          </label>
          <label className="flex items-start gap-3 cursor-pointer py-2">
            <input
              type="radio"
              checked={!settings.showImportanceMarkers}
              onChange={() => updateSetting('showImportanceMarkers', false)}
              className="w-4 h-4 mt-0.5"
            />
            <div>
              <div className="font-medium">No markers</div>
              <div className="text-sm text-muted-foreground">
                Don't show importance markers
              </div>
            </div>
          </label>
        </div>

        <p className="text-sm text-muted-foreground mt-4">
          Sarv Inbox works out what is important from what you did with similar messages before and from whether a message is written to you directly.
        </p>
      </div>
    </div>
  );
}
