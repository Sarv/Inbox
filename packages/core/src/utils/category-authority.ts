import type { EmailRecord } from '../types/models';

export interface ExistingCategoryClassification {
  source: 'provider' | 'user';
  categories: string[];
}

/** Canonical native provider classifications remain authoritative even before a definition is configured. */
export const GMAIL_NON_AUTHORITATIVE_CATEGORY_SLUGS = ['important', 'social', 'updates', 'forums', 'personal'] as const;

export const NATIVE_PROVIDER_CATEGORY_SLUGS = ['important', 'promotions', 'social', 'updates', 'forums', 'personal'] as const;

/** Unknown native category state is a retry condition, not unclassified mail. */
export function automaticCategorizationDeferred(
  email: Pick<EmailRecord, 'serverCategories' | 'manualCategories' | 'gmailCategoriesPending' | 'gmailImportant'>,
): boolean {
  return email.gmailCategoriesPending === true && !existingCategoryClassification(email);
}

/** Provider/user choices suppress automatic classification, never ordinary mailbox flags. */
export function existingCategoryClassification(
  email: Pick<EmailRecord, 'serverCategories' | 'manualCategories' | 'gmailImportant'>,
): ExistingCategoryClassification | null {
  if (Array.isArray(email.manualCategories)) {
    return { source: 'user', categories: [...email.manualCategories] };
  }
  const categories = providerCategorySelection(email.serverCategories, email.gmailImportant);
  if (categories.length > 0) return { source: 'provider', categories };
  return null;
}

/** Gmail's native tabs/Important are independent hints; only Promotions and custom labels own categories. */
export function providerCategorySelection(categories: readonly string[] | null | undefined, gmailImportant?: boolean | null): string[] {
  return [...(categories ?? [])].filter((slug) => typeof gmailImportant !== 'boolean' ||
    !(GMAIL_NON_AUTHORITATIVE_CATEGORY_SLUGS as readonly string[]).includes(slug));
}

/** A manual marker owns both on/off; a positive native marker survives an AI classification. */
export function independentImportance(email: Pick<EmailRecord, 'gmailImportant' | 'manualImportant'>): boolean | null {
  if (typeof email.manualImportant === 'boolean') return email.manualImportant;
  return email.gmailImportant === true ? true : null;
}

/**
 * What a new answer of the server changes in the categories a mail shows, or null when that
 * answer is the whole selection and replaces them.
 *
 * It is the whole selection only on a server that keeps categories on the message. An ordinary
 * one has room for the Important mark (and for the folder a mail lies in), so its silence about
 * Finance says nothing: only what came or went there changes, and what is `held` (set by hand
 * or by the AI) stays. The same while neither answer names a category besides Important.
 */
export function partialServerCategoryChange(
  previous: readonly string[] | null | undefined, current: readonly string[],
  { serverKeepsCategories = true, held = [] }: { serverKeepsCategories?: boolean; held?: readonly string[] } = {},
): { added: string[]; removed: string[] } | null {
  const before = previous ?? [];
  if (serverKeepsCategories && [...before, ...current].some((slug) => slug !== 'important')) return null;
  return {
    added: current.filter((slug) => !before.includes(slug)),
    removed: before.filter((slug) => !current.includes(slug) && (slug === 'important' || !held.includes(slug))),
  };
}

/** A user's own selection after such a change: only the Important mark follows the server. */
export function withServerImportance(selection: readonly string[], change: { added: readonly string[]; removed: readonly string[] }): string[] {
  const kept = selection.filter((slug) => slug !== 'important' || !change.removed.includes(slug));
  return change.added.includes('important') && !kept.includes('important') ? [...kept, 'important'] : kept;
}

/** Storage boundary parser: malformed metadata never invents a classification. */
export function parseCategorySelection(raw: unknown): string[] | null {
  if (raw == null) return null;
  try {
    const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(value) && value.every((v) => typeof v === 'string')
      ? [...new Set(value as string[])] : null;
  } catch { return null; }
}
