import type { FolderLabelMode } from '@sarvinbox/core';

/**
 * Whether categories are mirrored to the mail server ("Show categories on my mail
 * server"), and how a server with folders gets them. Off until the window has said what
 * this profile wants: nothing of ours is written to the user's server before that.
 */
export let categoryLabelConfig: { enabled: boolean; folderMode: FolderLabelMode } = { enabled: false, folderMode: 'copy' };

export function setCategoryLabelConfig(cfg: { enabled: boolean; folderMode: FolderLabelMode }): void {
  categoryLabelConfig = { enabled: !!cfg.enabled, folderMode: cfg.folderMode === 'move' ? 'move' : 'copy' };
}
