import { HardDrive } from 'lucide-react';
import { useEffect, useState } from 'react';

import { BannerBar } from './BannerBar';

/**
 * The disk has no room left. Main finds out when it cannot write its log file,
 * says so again every minute while it lasts, and once more when there is room
 * (electron/utils/file-logger.ts). New mail and drafts fail to save for the same
 * reason, one by one and out of sight, so this says it once and plainly.
 *
 * Dismissing it hides it until the disk has had room and is full again.
 */
export function DiskFullBanner() {
  const [full, setFull] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => window.electronAPI?.system?.onDiskFull?.((isFull) => {
    setFull(isFull);
    if (!isFull) setDismissed(false);
  }), []);

  if (!full || dismissed) return null;
  return (
    <BannerBar
      tone="danger"
      icon={<HardDrive className="h-4 w-4" />}
      onDismiss={() => setDismissed(true)}
      dismissTitle="Hide this until the disk is full again"
    >
      Your disk is full. New mail and drafts cannot be saved until you free some space.
    </BannerBar>
  );
}
