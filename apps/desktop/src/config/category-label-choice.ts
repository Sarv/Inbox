/**
 * "Mirror AI categories to my mailbox" as it stands in the settings blob.
 *
 * Pure, with no imports: the settings bootstrap reads it before anything else
 * of the app loads.
 */
export interface CategoryLabelChoice {
  enabled: boolean;
  /** On servers without labels: copy into the category's folder, or move there. */
  folderMode: 'copy' | 'move';
}

/** A new profile writes nothing to the mail server until the user asks for it. */
export const NEW_PROFILE_CATEGORY_LABELS: CategoryLabelChoice = { enabled: false, folderMode: 'copy' };

const field = (settings: unknown): Record<string, unknown> => {
  const value = (settings as { categoryLabels?: unknown } | null)?.categoryLabels;
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
};

/** The choice this profile has stored, or null when it has none. */
export function storedCategoryLabelChoice(settings: unknown): CategoryLabelChoice | null {
  const { enabled, folderMode } = field(settings);
  if (typeof enabled !== 'boolean') return null;
  return { enabled, folderMode: folderMode === 'move' ? 'move' : 'copy' };
}

/**
 * What a profile with no stored choice got from the versions before the default
 * changed: mirroring ON. Written into such a profile once, so that an update
 * does not switch anything for a user who already has these labels.
 */
export function categoryLabelsOfOlderVersion(settings: unknown): CategoryLabelChoice {
  return { enabled: true, folderMode: field(settings).folderMode === 'move' ? 'move' : 'copy' };
}
