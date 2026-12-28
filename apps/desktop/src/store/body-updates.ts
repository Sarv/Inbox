import type { EmailRecord } from '@sarvinbox/core';
import { bodyFieldsOf, fileFieldsOf } from '@sarvinbox/core/empty-body';

import { buildThreads } from '../utils/thread-utils';

import type { EmailsSlice, EmailStore } from './types';

/** How long stored texts are collected before the lists are drawn again: hundreds come in a row. */
const COLLECT_MS = 300;

/** What a stored text says about its message: the text, and the files found in it. */
const storedBodyFieldsOf = (message: Parameters<typeof bodyFieldsOf>[0] & Partial<EmailRecord>): Partial<EmailRecord> =>
  ({ ...(bodyFieldsOf(message) as Partial<EmailRecord>), ...fileFieldsOf(message) });

/**
 * Merge fetched body fields into any sectionData bucket that contains the
 * email(s). The sectioned inbox renders from sectionData (not `emails`), so
 * body/flag updates must patch it here or freshly-downloaded bodies never show
 * in the list. Returns a new sectionData object if anything changed, else null.
 */
export function mergeBodyIntoSectionData(
  sectionData: Record<string, any> | undefined,
  updates: ReadonlyMap<string, any>,
): Record<string, any> | null {
  if (!sectionData) return null;
  let next: Record<string, any> | null = null;
  for (const [sectionId, sd] of Object.entries(sectionData)) {
    const bucket = sd as any;
    if (!bucket?.emails) continue;
    let changed = false;
    const nextEmails = bucket.emails.map((e: any) => {
      const u = updates.get(e.id);
      if (!u) return e;
      changed = true;
      return { ...e, ...storedBodyFieldsOf(u) };
    });
    if (changed) {
      if (!next) next = { ...sectionData };
      next[sectionId] = { ...bucket, emails: nextEmails, threads: buildThreads(nextEmails) };
    }
  }
  return next;
}

/**
 * The texts main says it has stored (`body:fetched`), put into every row on screen that
 * shows the message. App hears them for as long as the window is open: they were heard only
 * while the list itself was asking, so a text the background download stored later left its
 * row without a preview line until the list was read again.
 */
export function bodyUpdateActions(
  set: (partial: Partial<EmailStore>) => void,
  get: () => EmailStore,
): Pick<EmailsSlice, 'noteStoredBody' | 'showStoredBodies'> {
  const pending = new Map<string, Partial<EmailRecord>>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const showStoredBodies = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (pending.size === 0) return;
    const updates = new Map(pending);
    pending.clear();

    const state = get();
    const patch: Partial<EmailStore> = {};
    for (const list of ['emails', 'threadEmails', 'searchResults'] as const) {
      if (!state[list].some((row) => updates.has(row.id))) continue;
      // The other rows stay the same objects: only a row that got its text is drawn again.
      patch[list] = state[list].map((row): EmailRecord => (updates.has(row.id) ? { ...row, ...updates.get(row.id) } : row));
    }
    const sections = mergeBodyIntoSectionData(state.sectionData, updates);
    if (sections) patch.sectionData = sections;
    if ([...state.loadingBodies].some((id) => updates.has(id))) {
      patch.loadingBodies = new Set([...state.loadingBodies].filter((id) => !updates.has(id)));
    }
    // Most of a first download is mail that no list shows: nothing is drawn for it.
    if (Object.keys(patch).length > 0) set(patch);
  };

  return {
    noteStoredBody: (email) => {
      if (!email?.id || !email.rawBody) return;
      pending.set(email.id, storedBodyFieldsOf(email));
      timer ??= setTimeout(showStoredBodies, COLLECT_MS);
    },
    showStoredBodies,
  };
}
