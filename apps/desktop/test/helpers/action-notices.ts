import { vi, type Mock } from 'vitest';

/**
 * What the app tells the user in a notice (`showActionNotice`) from now on, as
 * the calls of a spy. Asked for after the code under test was imported: with
 * `vi.resetModules()` every import has a notice store of its own.
 */
export async function toldInNotices(): Promise<Mock<(text: string) => void>> {
  const told = vi.fn<(text: string) => void>();
  const { useActionNoticeStore } = await import('../../src/store/action-notice');
  useActionNoticeStore.subscribe(({ notice }) => { if (notice) told(notice.text); });
  return told;
}
