import type { FilterCondition } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';
import { Filter as FilterIcon, Paperclip, X } from 'lucide-react';
import { useState, useEffect, useRef, useCallback } from 'react';

import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { useEmailStore } from '../store/email-store';
import { chosenSearchRange, searchRangeOptions } from '../store/search-range';
import { openFilterEditor } from '../utils/filter-draft-bridge';

import { ALL_MAIL, DATE_PERIODS, EMPTY_SEARCH, missingDatePart, paramsFromQuery, queryFromParams, searchPlaceOptions, sizeProblem, THIS_FOLDER, type AdvancedSearchParams } from './advanced-search';
import { Tooltip } from './Tooltip';

const log = createLogger('AdvancedSearch');

interface Contact {
  id: string;
  email: string;
  name: string | null;
  displayName: string | null;
}

/** The name the user typed for a contact wins over the one from mail. */
const suggestionName = (contact: Contact): string | null => contact.displayName || contact.name;

interface AdvancedSearchPanelProps {
  isOpen: boolean;
  onClose: () => void;
  onSearch: (query: string) => void;
  initialQuery?: string;
}

// Contact autocomplete input component
function ContactAutocomplete({
  value,
  onChange,
  label,
  autoFocus = false,
  showSuggestions,
  setShowSuggestions,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  autoFocus?: boolean;
  showSuggestions: boolean;
  setShowSuggestions: (show: boolean) => void;
}) {
  const [suggestions, setSuggestions] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);

  // Fetch contact suggestions
  const fetchSuggestions = useCallback(async (search: string) => {
    if (!search || search.length < 1) {
      setSuggestions([]);
      return;
    }

    setLoading(true);
    try {
      const result = await window.electronAPI.contacts.list({
        limit: 10,
        offset: 0,
        search,
        sortBy: 'relevance',
        sortOrder: 'desc',
      });

      if (result.success && result.data) {
        setSuggestions(result.data.contacts || []);
      }
    } catch (error) {
      log.error('could not load contact suggestions', errorDiagnostic(error));
    } finally {
      setLoading(false);
    }
  }, []);

  // Debounced search
  useEffect(() => {
    const timer = setTimeout(() => {
      fetchSuggestions(value);
    }, 150);
    return () => clearTimeout(timer);
  }, [value, fetchSuggestions]);

  // Close suggestions when clicking outside
  useEffect(() => {
    if (!showSuggestions) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        suggestionsRef.current &&
        !suggestionsRef.current.contains(e.target as Node) &&
        inputRef.current &&
        !inputRef.current.contains(e.target as Node)
      ) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [showSuggestions, setShowSuggestions]);

  // The cursor stays in the field: what is typed next belongs to this form.
  const handleSelect = (contact: Contact) => {
    onChange(contact.email);
    setShowSuggestions(false);
    inputRef.current?.focus();
  };

  return (
    <div className="flex items-center gap-4">
      <label className="w-28 text-sm text-muted-foreground flex-shrink-0">{label}</label>
      <div className="flex-1 relative">
        <input
          ref={inputRef}
          type="text"
          value={value}
          aria-label={label}
          autoFocus={autoFocus}
          onChange={(e) => { onChange(e.target.value); setShowSuggestions(true); }}
          onClick={() => setShowSuggestions(true)}
          className="w-full px-3 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm"
        />

        {/* Suggestions dropdown */}
        {showSuggestions && (value.length > 0 || suggestions.length > 0) && (
          <div
            ref={suggestionsRef}
            className="absolute left-0 right-0 top-full mt-1 bg-popover border border-border rounded-lg shadow-lg z-50 max-h-48 overflow-y-auto"
          >
            {loading ? (
              <div className="px-3 py-2 text-sm text-muted-foreground">Loading...</div>
            ) : suggestions.length > 0 ? (
              suggestions.map((contact) => (
                <button
                  key={contact.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelect(contact)}
                  className="w-full px-3 py-2 text-left hover:bg-accent flex items-center gap-2 text-sm"
                >
                  <div className="w-7 h-7 rounded-full bg-primary/10 flex items-center justify-center text-xs font-medium text-primary flex-shrink-0">
                    {(suggestionName(contact) || contact.email)[0].toUpperCase()}
                  </div>
                  <div className="min-w-0 flex-1">
                    {suggestionName(contact) && (
                      <div className="font-medium truncate">{suggestionName(contact)}</div>
                    )}
                    <div className={`truncate ${suggestionName(contact) ? 'text-muted-foreground text-xs' : ''}`}>
                      {contact.email}
                    </div>
                  </div>
                </button>
              ))
            ) : value.length > 0 ? (
              <div className="px-3 py-2 text-sm text-muted-foreground">No contacts found</div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

export function AdvancedSearchPanel({ isOpen, onClose, onSearch, initialQuery = '' }: AdvancedSearchPanelProps) {
  const store = useEmailStore();
  const range = chosenSearchRange(store) === 'all' ? ALL_MAIL : THIS_FOLDER;
  const [params, setParams] = useState<AdvancedSearchParams>(EMPTY_SEARCH);
  const searchIn = params.searchIn || range;
  /** The contact field whose suggestions are open. */
  const [suggesting, setSuggesting] = useState<'from' | 'to' | null>(null);

  // Escape closes the suggestions first, then the form, and never the mail behind it.
  useEscapeToClose(isOpen, () => {
    if (suggesting && params[suggesting]) setSuggesting(null);
    else onClose();
  });

  // The form shows the search in the box, whichever of the two wrote it.
  useEffect(() => {
    if (isOpen) { setParams(paramsFromQuery(initialQuery)); setSuggesting(null); }
  }, [isOpen, initialQuery]);

  const missingDate = missingDatePart(params);
  const wrongSize = sizeProblem(params);

  const handleSearch = () => {
    // Half a period, or a size that is no number, is no filter: searching without it would list the wrong mail.
    if (missingDate || wrongSize) return;
    if (searchIn !== range && !searchIn.startsWith('in:')) store.chooseSearchRange(searchIn === ALL_MAIL ? 'all' : 'folder');
    onSearch(queryFromParams({ ...params, searchIn }));
    onClose();
  };

  // Map the text criteria to filter-rule conditions. Only the fields a filter can
  // match on carry over (from/to/subject/words); size, date and attachment have
  // no FilterCondition equivalent, so they're deliberately dropped — mirrors
  // Gmail, where "Create filter" keeps the matchable criteria and drops the rest.
  const buildFilterConditions = (): FilterCondition[] => {
    const conditions: FilterCondition[] = [];
    if (params.from.trim()) conditions.push({ field: 'from', operator: 'contains', value: params.from.trim() });
    if (params.to.trim()) conditions.push({ field: 'to', operator: 'contains', value: params.to.trim() });
    if (params.subject.trim()) conditions.push({ field: 'subject', operator: 'contains', value: params.subject.trim() });
    if (params.hasWords.trim()) conditions.push({ field: 'body', operator: 'contains', value: params.hasWords.trim() });
    if (params.doesntHave.trim()) conditions.push({ field: 'body', operator: 'notContains', value: params.doesntHave.trim() });
    return conditions;
  };

  const hasFilterableCriteria =
    !!(params.from.trim() || params.to.trim() || params.subject.trim() || params.hasWords.trim() || params.doesntHave.trim());

  // Turn the current criteria into a new filter: stash a pre-filled draft and
  // deep-link to Settings → Filters, where the user picks the actions and saves.
  const handleCreateFilter = () => {
    openFilterEditor({ name: '', matchType: 'all', conditions: buildFilterConditions() });
    onClose();
  };

  const handleClear = () => {
    setParams(EMPTY_SEARCH);
  };

  if (!isOpen) return null;

  const thisFolder = searchRangeOptions({ ...store, searchQuery: '' }).options[0].label;
  const folderOptions = [
    { value: THIS_FOLDER, label: thisFolder },
    { value: ALL_MAIL, label: 'All mail' },
    // The open folder is the first choice already.
    ...searchPlaceOptions(store.folders, searchIn)
      .filter(({ value, label }) => value === searchIn || `In ${label}` !== thisFolder),
  ];

  return (
    <div role="dialog" aria-label="Advanced search" className="absolute left-0 top-full mt-1 bg-popover border border-border rounded-lg shadow-xl z-[100] overflow-hidden w-[560px]">
      {/* Header with close button */}
      <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-muted/30">
        <span className="text-sm font-medium">Advanced Search</span>
        <Tooltip content="Close" delayMs={40}>
          <button
            onClick={onClose}
            aria-label="Close"
            className="p-1 hover:bg-accent rounded-md text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>

      {/* Form Content */}
      <div className="p-5 space-y-4">
        {/* From - with autocomplete */}
        <ContactAutocomplete
          label="From"
          autoFocus
          value={params.from}
          onChange={(value) => setParams({ ...params, from: value })}
          showSuggestions={suggesting === 'from'}
          setShowSuggestions={(show) => setSuggesting(show ? 'from' : null)}
        />

        {/* To - with autocomplete */}
        <ContactAutocomplete
          label="To"
          value={params.to}
          onChange={(value) => setParams({ ...params, to: value })}
          showSuggestions={suggesting === 'to'}
          setShowSuggestions={(show) => setSuggesting(show ? 'to' : null)}
        />

        {/* Subject */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0">Subject</label>
          <input
            type="text"
            aria-label="Subject"
            value={params.subject}
            onChange={(e) => setParams({ ...params, subject: e.target.value })}
            placeholder=""
            className="flex-1 px-3 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm"
          />
        </div>

        {/* Has the words */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0">Has the words</label>
          <input
            type="text"
            aria-label="Has the words"
            value={params.hasWords}
            onChange={(e) => setParams({ ...params, hasWords: e.target.value })}
            placeholder=""
            className="flex-1 px-3 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm"
          />
        </div>

        {/* Doesn't have */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0">Doesn't have</label>
          <input
            type="text"
            aria-label="Doesn't have"
            value={params.doesntHave}
            onChange={(e) => setParams({ ...params, doesntHave: e.target.value })}
            placeholder=""
            className="flex-1 px-3 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm"
          />
        </div>

        {/* Size */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0">Size</label>
          <div className="flex-1 flex items-center gap-2 flex-wrap">
            <select
              value={params.sizeOperator}
              onChange={(e) => setParams({ ...params, sizeOperator: e.target.value as 'greater' | 'less' })}
              className="px-2 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm cursor-pointer"
            >
              <option value="greater">greater than</option>
              <option value="less">less than</option>
            </select>
            <input
              type="text"
              inputMode="decimal"
              aria-label="Size"
              value={params.sizeValue}
              onChange={(e) => setParams({ ...params, sizeValue: e.target.value })}
              className="w-16 px-2 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm"
            />
            <select
              value={params.sizeUnit}
              onChange={(e) => setParams({ ...params, sizeUnit: e.target.value as 'MB' | 'KB' | 'bytes' })}
              className="px-2 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm cursor-pointer"
            >
              <option value="MB">MB</option>
              <option value="KB">KB</option>
              <option value="bytes">bytes</option>
            </select>
            {wrongSize && <p role="alert" className="w-full text-xs text-amber-600 dark:text-amber-400">{wrongSize}</p>}
          </div>
        </div>

        {/* Date within */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0">Date within</label>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <select
                value={params.dateWithin}
                onChange={(e) => setParams({ ...params, dateWithin: e.target.value })}
                aria-label="Period"
                className="px-2 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm cursor-pointer min-w-[90px]"
              >
                <option value="">Select...</option>
                {DATE_PERIODS.map((period) => <option key={period.value} value={period.value}>{period.label}</option>)}
              </select>
              <span className="text-sm text-muted-foreground flex-shrink-0">up to</span>
              <input
                type="date"
                value={params.dateValue}
                onChange={(e) => setParams({ ...params, dateValue: e.target.value })}
                aria-label="Last day"
                className="flex-1 px-2 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm min-w-0"
              />
            </div>
            {missingDate && <p role="alert" className="mt-1.5 text-xs text-amber-600 dark:text-amber-400">{missingDate}</p>}
          </div>
        </div>

        {/* Search in */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0">Search</label>
          <select
            value={searchIn}
            aria-label="Folder to search"
            onChange={(e) => setParams({ ...params, searchIn: e.target.value })}
            className="flex-1 px-3 py-1.5 bg-background border-b border-input focus:border-primary focus:outline-none text-sm cursor-pointer"
          >
            {folderOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>

        {/* Has attachment */}
        <div className="flex items-center gap-4">
          <label className="w-28 text-sm text-muted-foreground flex-shrink-0"></label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={params.hasAttachment}
              onChange={(e) => setParams({ ...params, hasAttachment: e.target.checked })}
              className="w-4 h-4 rounded border-input text-primary focus:ring-primary"
            />
            <Paperclip className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm">Has attachment</span>
          </label>
        </div>
      </div>

      {/* Footer with buttons */}
      <div className="flex items-center justify-end gap-4 px-5 py-4 border-t border-border bg-muted/30">
        <button
          onClick={handleClear}
          className="px-5 py-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          Clear
        </button>
        <button
          onClick={handleCreateFilter}
          disabled={!hasFilterableCriteria}
          title={hasFilterableCriteria ? 'Create a filter from these criteria' : 'Add From, To, Subject or words first'}
          className="px-4 py-2 border border-input rounded-md text-sm font-medium text-foreground hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5"
        >
          <FilterIcon className="h-4 w-4" />
          Create filter
        </button>
        <button
          onClick={handleSearch}
          className="px-6 py-2 bg-primary text-primary-foreground rounded-md text-sm font-medium hover:bg-primary/90 transition-colors"
        >
          Search
        </button>
      </div>
    </div>
  );
}
