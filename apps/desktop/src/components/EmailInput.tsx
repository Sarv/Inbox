import { angleBracketed } from '@sarvinbox/core/address-tokens';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { foldText } from '@sarvinbox/core/fold-text';
import { createLogger } from '@sarvinbox/core/logger';
import { X } from 'lucide-react';
import { useState, KeyboardEvent, useId, useRef, useEffect, useCallback, useMemo } from 'react';

import { composerHasCursor } from '../hooks/useComposerKeys';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import { formatRecipient, readRecipientText, recipientEntries, recipientName } from '../utils/recipient-text';

import { Avatar } from './Avatar';
import { IconButton } from './Tooltip';

const logger = createLogger('EmailInput');

interface EmailInputProps {
  value: string;
  onChange: (value: string) => void;
  /** The field's name for a screen reader: the placeholder goes with the first person. */
  label?: string;
  placeholder?: string;
  autoFocus?: boolean;
  onTabOut?: () => void;
  onPendingChange?: (value: string) => void;
}

interface ContactSuggestion {
  id: string;
  email: string;
  name: string | null;
  displayName: string | null;
  lastSeen: number;
  emailCount: number;
}

// Extract email from "Name <email>" format or return as-is
const extractEmail = (input: string): string => {
  const inner = angleBracketed(input);
  return inner !== null ? inner.trim() : input.trim();
};

/** Whether the text is one or more complete addresses and nothing else. */
const isCompleteAddress = (input: string): boolean => {
  const { recipients, rest } = readRecipientText(input);
  return recipients.length > 0 && !rest;
};

// Capitalize each word written all in one case; "McDonald" is already as its owner writes it.
const capitalizeWords = (str: string): string => {
  return str
    .split(/[\s]+/)
    .map(word => (word === word.toLowerCase() || word === word.toUpperCase()
      ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
      : word))
    .join(' ');
};

/** A contact's name: as the user typed it, else the one from mail with its words capitalized. */
const contactName = (contact: { displayName: string | null; name: string | null }): string | null =>
  contact.displayName || (contact.name ? capitalizeWords(contact.name) : null);

const formatDisplayName = (contact: { displayName: string | null; name: string | null; email: string }): string =>
  contactName(contact) ?? capitalizeWords(contact.email.split('@')[0]);

/** The contact's address, or a word of its name, starts with what was typed. */
const startsWithTyped = (contact: ContactSuggestion, typed: string): boolean =>
  [contact.email, contact.name, contact.displayName].some((text) => !!text && ` ${foldText(text)}`.includes(` ${foldText(typed)}`));

export function EmailInput({ value, onChange, label, placeholder, autoFocus, onTabOut, onPendingChange }: EmailInputProps) {
  const [inputValue, setInputValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // The text the suggestions on screen answer ('' for none yet). While the user
  // types on, the list still shows the previous text's answer: Enter must not
  // take from it.
  const [suggestionsFor, setSuggestionsFor] = useState('');
  // The user chose a row with the arrow keys (the first row is only preselected).
  const [movedByKeys, setMovedByKeys] = useState(false);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  // Enter or Tab was pressed on this text before its people were looked up.
  const enteredRef = useRef<string | null>(null);
  // The cursor went to another field: a list found now would open over that one.
  const leftRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (onPendingChange) {
      onPendingChange(inputValue);
    }
  }, [inputValue, onPendingChange]);

  // Parse emails from value string
  const emails = useMemo(() => recipientEntries(value), [value]);

  // Get just the email addresses for duplicate checking
  const emailAddresses = useMemo(() =>
    emails.map(e => extractEmail(e).toLowerCase()),
    [emails]
  );

  // Ref to track current email addresses (avoids dependency issues)
  const emailAddressesRef = useRef<string[]>([]);
  emailAddressesRef.current = emailAddresses;

  // Single auto-clear timer for the transient error message. Held in a ref so
  // we can clear the previous one before scheduling a new flash, and clear it
  // on unmount so we never setState after the component is gone.
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Deferred blur-commit timer (see handleBlur) — tracked so it can be
  // cleared on unmount, avoiding a setState after the component is gone.
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** `ms` left out: the text it is about is still in the box, so it stays until that changes. */
  const flashError = useCallback((message: string, ms?: number) => {
    setError(message);
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    errorTimerRef.current = ms === undefined ? null : setTimeout(() => {
      errorTimerRef.current = null;
      setError(null);
    }, ms);
  }, []);
  const sayNotAnAddress = useCallback((text: string) => flashError(`\u201c${text}\u201d is not an email address`), [flashError]);

  // Clear any pending timers on unmount.
  useEffect(() => () => {
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
  }, []);

  /** Nobody to suggest for `query`: the text was looked up, or is too short to be. */
  const noSuggestions = useCallback((query: string) => {
    setSuggestions([]);
    setShowSuggestions(false);
    setSuggestionsFor(query);
    if (query && enteredRef.current === query) sayNotAnAddress(query);
    enteredRef.current = null;
  }, [sayNotAnAddress]);

  // Search contacts function with smart sorting
  // Uses 'relevance' sort which weights recent activity higher than total count
  const searchContacts = useCallback(async (query: string, search: { stale: boolean }) => {
    setLoading(true);
    try {
      // Use 'relevance' sort: recent contacts rank higher even with fewer emails
      const result = await window.electronAPI.contacts.list({
        limit: 15,
        offset: 0,
        search: query,
        sortBy: 'relevance',
        sortOrder: 'desc',
      });
      // The text changed or was added meanwhile: this list answers nothing now.
      if (search.stale) return;

      if (result.success && result.data) {
        const queryLower = query.toLowerCase();
        const queryName = foldText(query);
        const currentEmailAddresses = emailAddressesRef.current;

        // Apply additional sort for exact matches within relevance-sorted results
        const sorted = [...result.data.contacts].sort((a, b) => {
          const aEmail = a.email.toLowerCase();
          const bEmail = b.email.toLowerCase();
          const aName = foldText(a.displayName || a.name || '');
          const bName = foldText(b.displayName || b.name || '');

          // Exact email match gets highest priority
          const aExactEmail = aEmail === queryLower;
          const bExactEmail = bEmail === queryLower;
          if (aExactEmail && !bExactEmail) return -1;
          if (bExactEmail && !aExactEmail) return 1;

          // Name starts with query (prioritized over email prefix)
          const aStartsName = aName.startsWith(queryName);
          const bStartsName = bName.startsWith(queryName);
          if (aStartsName && !bStartsName) return -1;
          if (bStartsName && !aStartsName) return 1;

          // Email starts with query
          const aStartsEmail = aEmail.startsWith(queryLower);
          const bStartsEmail = bEmail.startsWith(queryLower);
          if (aStartsEmail && !bStartsEmail) return -1;
          if (bStartsEmail && !aStartsEmail) return 1;

          // Keep backend relevance order for other cases
          return 0;
        });

        // Filter out already added emails, limit to 10
        const filtered = sorted.filter(c => !currentEmailAddresses.includes(c.email.toLowerCase())).slice(0, 10);

        if (filtered.length === 0) {
          noSuggestions(query);
          return;
        }
        enteredRef.current = null;
        setSuggestions(filtered);
        setShowSuggestions(!leftRef.current);
        // A complete address stands for itself: only its own contact is offered
        // ready to take, never one that merely contains the typed text.
        setSelectedIndex(isCompleteAddress(query) && filtered[0]?.email.toLowerCase() !== queryLower ? -1 : 0);
        setMovedByKeys(false);
        setSuggestionsFor(query);
      } else {
        noSuggestions(query);
      }
    } catch (error) {
      logger.warn('Contact suggestions failed:', errorDiagnostic(error));
      if (!search.stale) noSuggestions(query);
    } finally {
      if (!search.stale) setLoading(false);
    }
  }, [noSuggestions]); // The current addresses come from a ref

  // Debounced search on input change
  useEffect(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
    }

    const query = inputValue.trim();
    const search = { stale: false };
    if (query.length >= 2) {
      debounceRef.current = setTimeout(() => {
        searchContacts(query, search);
      }, 150);
    } else {
      noSuggestions(query);
      setLoading(false);
    }

    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }
      search.stale = true;
    };
  }, [inputValue, searchContacts, noSuggestions]);

  // Close suggestions on click outside
  useEffect(() => {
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
  }, []);

  // Delayed autoFocus — avoids capturing the keyboard shortcut key (e.g. "f" for forward)
  useEffect(() => {
    if (!autoFocus) return;
    const timer = setTimeout(() => {
      if (!composerHasCursor(inputRef.current)) inputRef.current?.focus();
    }, 120);
    return () => clearTimeout(timer);
  }, []);

  const selectSuggestion = (contact: ContactSuggestion) => {
    // Check for duplicates
    if (emailAddresses.includes(contact.email.toLowerCase())) {
      flashError('Email already added', 2000);
      setInputValue('');
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }

    // Format as "Name <email>" if name exists, otherwise just email
    const newEmails = [...emails, formatRecipient(contactName(contact), contact.email)];
    onChange(newEmails.join(', '));
    setInputValue('');
    setError(null);
    setSuggestions([]);
    setShowSuggestions(false);
    setSelectedIndex(0);
    inputRef.current?.focus();
  };

  const addEmail = (input: string) => {
    const trimmed = input.trim();
    if (!trimmed) return;

    // Handles a plain address and "Name <address>"; anything else in the text
    // and it is not an address yet.
    const { recipients, rest } = readRecipientText(trimmed);
    if (recipients.length === 0 || rest) {
      sayNotAnAddress(trimmed);
      return;
    }

    // Check for duplicates
    const fresh = withoutKnown(recipients);
    if (fresh.length === 0) {
      flashError('Email already added', 2000);
      setInputValue('');
      return;
    }

    onChange([...emails, ...fresh].join(', '));
    setInputValue('');
    setError(null);
  };

  /** `recipients` as this field keeps them, without the ones already in it (or twice in the text). */
  const withoutKnown = (recipients: ReturnType<typeof readRecipientText>['recipients']): string[] => {
    const seen = new Set(emailAddresses);
    return recipients.flatMap(({ name, address }) => {
      const key = address.toLowerCase();
      if (seen.has(key)) return [];
      seen.add(key);
      // The contact of exactly this address brings its name; no other contact does.
      const known = name ? undefined : suggestions.find((contact) => contact.email.toLowerCase() === key);
      return [formatRecipient(name ?? (known ? contactName(known) : null), address)];
    });
  };

  const removeEmail = (index: number) => {
    const newEmails = emails.filter((_, i) => i !== index);
    onChange(newEmails.join(', '));
  };

  const listOpen = showSuggestions && suggestions.length > 0;
  // Before the composer hears the key: the first Escape closes this list, not the message.
  useEscapeToClose(listOpen, () => {
    setShowSuggestions(false);
    setSelectedIndex(0);
  });

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const typed = inputValue.trim();
    const complete = isCompleteAddress(typed);
    const listIsCurrent = suggestionsFor === typed;

    // Handle suggestion navigation
    if (listOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        // The list still answers an earlier text; the right one is on its way.
        if (!listIsCurrent) return;
        const last = suggestions.length - 1;
        setSelectedIndex(prev => (e.key === 'ArrowDown'
          ? (prev < last ? prev + 1 : 0)
          : (prev > 0 ? prev - 1 : last)));
        setMovedByKeys(true);
        return;
      }
      // Enter and Tab take the highlighted person, but never instead of a
      // complete address the user typed, unless they moved to that row. A list
      // that answers less text than is there now offers its person only while
      // the name still fits: "neh", the list, "a" and a quick Tab mean Neha.
      const highlighted = suggestions[selectedIndex];
      const takes = highlighted && (listIsCurrent ? !complete || movedByKeys : !complete && startsWithTyped(highlighted, typed));
      if ((e.key === 'Enter' || e.key === 'Tab') && takes) {
        e.preventDefault();
        selectSuggestion(highlighted);
        return;
      }
    }

    // Enter or Tab on a name whose people have not been looked up yet: the list
    // is about to open, so there is nothing to choose from and nothing wrong
    // either. Nobody found, the user reads that it is not an address.
    if ((e.key === 'Enter' || e.key === 'Tab') && typed && !complete && !listIsCurrent) {
      enteredRef.current = typed;
      e.preventDefault();
      return;
    }

    if (e.key === 'Tab' && onTabOut) {
      // If no suggestion selected, commit current input and move to next field
      if (inputValue.trim()) {
        addEmail(inputValue);
        setShowSuggestions(false);
      }
      e.preventDefault();
      onTabOut();
      return;
    }

    // A space ends an address, but it is part of a name being looked up ("Priya Rao").
    if (e.key === ' ' && typed && !complete) return;

    if (e.key === 'Enter' || e.key === ',' || e.key === ';' || e.key === ' ') {
      e.preventDefault();
      if (inputValue.trim()) {
        addEmail(inputValue);
        setShowSuggestions(false);
      }
    } else if (e.key === 'Backspace' && !inputValue && emails.length > 0) {
      // Remove last email when backspace is pressed on empty input
      removeEmail(emails.length - 1);
    }
  };

  const handleBlur = () => {
    leftRef.current = true;
    // Delay to allow suggestion click to register
    if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    blurTimerRef.current = setTimeout(() => {
      blurTimerRef.current = null;
      if (inputValue.trim() && !showSuggestions) {
        addEmail(inputValue);
      }
    }, 150);
  };

  const handleFocus = () => {
    leftRef.current = false;
    if (inputValue.length >= 2 && suggestions.length > 0) {
      setShowSuggestions(true);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const { recipients, rest } = readRecipientText(e.clipboardData.getData('text'));
    // No address in it (a name to look up, half an address): an ordinary paste.
    if (recipients.length === 0) return;
    e.preventDefault();

    const fresh = withoutKnown(recipients);
    if (fresh.length > 0) onChange([...emails, ...fresh].join(', '));

    // As any paste, it replaces the selected text. What could not be read as an
    // address stays in the box, where the user can see and correct it.
    const { selectionStart, selectionEnd } = e.currentTarget;
    const before = inputValue.slice(0, selectionStart ?? inputValue.length);
    const after = inputValue.slice(selectionEnd ?? inputValue.length);
    setInputValue([before, rest, after].map((part) => part.trim()).filter(Boolean).join(' '));
    if (rest) flashError('Part of the pasted text is not an email address', 3000);
  };

  // Render email chip with name and email formatted nicely
  const renderEmailChip = (emailStr: string, index: number) => {
    const name = recipientName(emailStr);
    const email = extractEmail(emailStr);

    return (
      <span
        key={index}
        className="inline-flex items-center gap-1 px-2 py-0.5 bg-accent text-accent-foreground rounded-md text-sm"
        title={emailStr}
      >
        {name ? (
          <>
            <span className="font-medium">{capitalizeWords(name)}</span>
            <span className="text-muted-foreground text-xs">&lt;{email}&gt;</span>
          </>
        ) : (
          email
        )}
        <IconButton
          tooltip={`Remove ${email}`}
          icon={<X className="h-3 w-3" />}
          size="xs"
          variant="bare"
          className="hover:bg-muted-foreground/20 rounded-full"
          onClick={() => removeEmail(index)}
        />
      </span>
    );
  };

  return (
    <div className="flex-1 flex flex-wrap items-center gap-1.5 px-2 py-2 min-h-[44px] relative">
      {emails.map((email, index) => renderEmailChip(email, index))}
      <div className="relative flex-1 min-w-[120px]">
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          onChange={(e) => { setInputValue(e.target.value); setError(null); enteredRef.current = null; }}
          aria-label={label}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listOpen ? listId : undefined}
          aria-activedescendant={listOpen && selectedIndex >= 0 ? `${listId}-${selectedIndex}` : undefined}
          aria-invalid={error ? true : undefined}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          onFocus={handleFocus}
          onPaste={handlePaste}
          placeholder={emails.length === 0 ? placeholder : ''}
          className="w-full bg-transparent outline-none text-sm"
          autoComplete="off"
        /* autoFocus handled via useEffect below to avoid capturing the triggering keypress */
        />

        {/* Suggestions Dropdown */}
        {listOpen && (
          <div
            ref={suggestionsRef}
            id={listId}
            role="listbox"
            aria-label="People"
            className="absolute left-0 top-full mt-1 w-72 max-h-60 overflow-y-auto bg-popover border border-border rounded-md shadow-lg z-50"
          >
            {suggestions.map((contact, index) => (
              <button
                key={contact.id}
                id={`${listId}-${index}`}
                type="button"
                role="option"
                aria-selected={index === selectedIndex}
                tabIndex={-1}
                onClick={() => selectSuggestion(contact)}
                onMouseEnter={() => { setSelectedIndex(index); setMovedByKeys(false); }}
                className={`w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-accent transition-colors ${index === selectedIndex ? 'bg-accent' : ''
                  }`}
              >
                {/* Avatar: colored initials + Gravatar photo when available */}
                <Avatar email={contact.email} name={formatDisplayName(contact)} size={32} />

                {/* Contact Info */}
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">
                    {formatDisplayName(contact)}
                  </div>
                  <div className="text-xs text-muted-foreground truncate">
                    {contact.email}
                  </div>
                </div>

                {/* Email count badge */}
                <div className="text-[10px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded flex-shrink-0">
                  {contact.emailCount}
                </div>
              </button>
            ))}
          </div>
        )}

        {/* Loading indicator */}
        {loading && inputValue.length >= 2 && (
          <div className="absolute right-0 top-1/2 -translate-y-1/2">
            <div className="w-3 h-3 border border-primary border-t-transparent rounded-full animate-spin" />
          </div>
        )}
      </div>
      {error && (
        <span role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</span>
      )}
    </div>
  );
}
