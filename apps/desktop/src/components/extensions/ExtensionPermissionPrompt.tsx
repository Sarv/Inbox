import { AlertTriangle, FileCheck, X } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';

import {
  describePermission,
  EXTENSION_TRUST_NOTICE,
  formatDownloadSize,
  hasHighRiskPermission,
  sortPermissionsByRisk,
  type SurfaceSource,
} from '../../utils/extension-marketplace-display';
import { Tooltip } from '../Tooltip';

import { ExtensionScreenshots, ExtensionSurfaces, type ScreenshotItem } from './ExtensionSurfaces';

/**
 * The consent step before anything from the registry is installed.
 *
 * An extension's code runs in a sandbox with no access to the user's files and no
 * network of its own, so what it can reach is what it is granted here, and the only
 * thing standing between "a stranger published this" and "it can read every message
 * you have" is this dialog. The dialog therefore ALWAYS says so, whatever the
 * extension asks for, and states the permissions in plain language, riskiest first,
 * never pre-selected or collapsed.
 *
 * What the user sees here is sent back to the main process on confirm and
 * re-checked against the registry: if the extension's permissions changed
 * between this dialog opening and Install being clicked, the install is refused
 * rather than quietly granted the new set.
 *
 * The checksum is shown, not hidden behind a disclosure, because it is the
 * other half of the trust story — the app refuses the download outright if the
 * bytes do not hash to this value.
 */
export interface PermissionPromptExtension {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  permissions: string[];
  sourceUrl: string;
  homepage?: string;
  download: { url: string; sha256: string; size: number };
  /** What it contributes, for the "what it does" section. Absent on an older registry. */
  contributes?: SurfaceSource['contributes'];
  screenshots?: ScreenshotItem[];
}

interface ExtensionPermissionPromptProps {
  extension: PermissionPromptExtension;
  /**
   * The installed copy this would replace, or nothing on a first install. Someone who is
   * asked about an update has already agreed to most of the list, so the question names
   * the version it moves to and marks what is new: the part they have to decide about.
   */
  replaces?: { version: string; grantedPermissions: readonly string[] };
  /** Set while the install is running, so the dialog can show progress and lock. */
  installing?: boolean;
  error?: string | null;
  onConfirm: (permissions: string[]) => void;
  onCancel: () => void;
}

interface PromptWords {
  title: string;
  subtitle: string;
  confirm: string;
  confirmHint: string;
  busy: string;
}

/** The question, by what pressing the button would do: install, update, or put a copy right. */
function promptWords(
  extension: PermissionPromptExtension,
  replaces: ExtensionPermissionPromptProps['replaces']
): PromptWords {
  if (!replaces) {
    return {
      title: `Install ${extension.name}?`,
      subtitle: `v${extension.version} by ${extension.author}`,
      confirm: 'Install',
      confirmHint: 'Grant these permissions and install',
      busy: 'Installing...',
    };
  }
  if (replaces.version === extension.version) {
    return {
      title: `Install ${extension.name} again?`,
      subtitle: `v${extension.version} by ${extension.author}. Part of the installed copy is missing; your settings are kept.`,
      confirm: 'Install again',
      confirmHint: 'Grant these permissions and install it again',
      busy: 'Installing...',
    };
  }
  return {
    title: `Update ${extension.name} to ${extension.version}?`,
    subtitle: `v${replaces.version} is installed, by ${extension.author}. Your settings are kept.`,
    confirm: 'Update',
    confirmHint: 'Grant these permissions and update',
    busy: 'Updating...',
  };
}

/** Over the list of an extension that is already installed: how much of it is a new question. */
function describeNewPermissions(count: number): string {
  if (count === 0) return 'Nothing new: it already has all of these.';
  return count === 1 ? 'One of these is new, and is marked.' : `${count} of these are new, and are marked.`;
}

export function ExtensionPermissionPrompt({
  extension,
  replaces,
  installing = false,
  error,
  onConfirm,
  onCancel,
}: ExtensionPermissionPromptProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const permissions = useMemo(
    () => sortPermissionsByRisk(extension.permissions),
    [extension.permissions]
  );
  const sensitive = hasHighRiskPermission(extension.permissions);
  const newPermissions = useMemo(() => {
    if (!replaces) return new Set<string>();
    const granted = new Set(replaces.grantedPermissions);
    return new Set(extension.permissions.filter((permission) => !granted.has(permission)));
  }, [extension.permissions, replaces]);
  const words = promptWords(extension, replaces);

  // Focus lands on Cancel, not Install: the safe choice should be the one a
  // stray Enter takes.
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !installing) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [installing, onCancel]);

  return (
    <div
      className="fixed inset-0 z-[260] flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="extension-permission-title"
    >
      <div className="bg-card border border-border rounded-lg shadow-2xl w-full max-w-lg max-h-[85vh] flex flex-col">
        <div className="flex items-start justify-between gap-3 p-4 border-b border-border">
          <div className="min-w-0">
            <h2 id="extension-permission-title" className="font-semibold truncate">
              {words.title}
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              {words.subtitle}
            </p>
          </div>
          <Tooltip content="Cancel" delayMs={40}>
            <button
              type="button"
              onClick={onCancel}
              disabled={installing}
              aria-label="Cancel"
              className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 shrink-0 disabled:opacity-50"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </div>

        <div className="p-4 overflow-y-auto flex-1">
          <p className="text-sm text-muted-foreground">{extension.description}</p>

          <ExtensionScreenshots screenshots={extension.screenshots} className="mt-3" />

          {/* Before the permissions, deliberately: "what will this do and where
              will I see it" is the question being asked, and a permission list
              on its own has never answered it. */}
          <ExtensionSurfaces
            source={{ permissions: extension.permissions, contributes: extension.contributes }}
            heading="What it does, and where you will see it"
            className="mt-4"
          />

          {/* "What it asks the app for", never "what it will be able to do": the
              list limits only what it can ask the app to do. What its code can
              do on its own is the notice below. */}
          <h3 className="text-sm font-medium mt-4 mb-2">
            What it asks the app for:
          </h3>
          {replaces && (
            <p className="text-sm text-muted-foreground mb-2">{describeNewPermissions(newPermissions.size)}</p>
          )}
          {permissions.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No app permissions.
            </p>
          ) : (
            <ul className="space-y-2">
              {permissions.map((permission) => {
                const info = describePermission(permission);
                return (
                  <li key={permission} className="flex items-start gap-2.5">
                    <span aria-hidden="true" className="text-base leading-5 shrink-0">
                      {info.icon}
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm flex items-center gap-2">
                        {info.name}
                        {info.risk === 'high' && (
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-red-500/10 text-red-500">
                            Sensitive
                          </span>
                        )}
                        {newPermissions.has(permission) && (
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-blue-500/10 text-blue-500">
                            New
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground">{info.description}</div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {/* Always shown, even with no permissions at all: an extension's code is
              not confined to what it asks the app for. */}
          <div
            role="note"
            className="mt-4 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 flex items-start gap-2.5"
          >
            <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0 mt-0.5" />
            <div className="text-xs text-muted-foreground space-y-1">
              <p>{EXTENSION_TRUST_NOTICE}</p>
              {sensitive && <p>It also asks for sensitive permissions, marked above.</p>}
            </div>
          </div>

          <div className="mt-4 p-3 rounded-lg bg-muted/50">
            <div className="flex items-center gap-2 text-xs font-medium mb-1.5">
              <FileCheck className="h-3.5 w-3.5 text-muted-foreground" />
              Download checksum
            </div>
            <dl className="text-xs text-muted-foreground space-y-1">
              <div className="flex gap-2">
                <dt className="shrink-0 w-16">Source</dt>
                <dd className="truncate">{extension.sourceUrl}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0 w-16">Size</dt>
                <dd>{formatDownloadSize(extension.download.size)}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0 w-16">SHA-256</dt>
                <dd className="font-mono break-all">{extension.download.sha256}</dd>
              </div>
            </dl>
            <p className="text-[11px] text-muted-foreground mt-2">
              The download is rejected if it does not match this checksum. The
              checksum comes from the same registry as the extension, so it
              catches a damaged download, not a malicious author.
            </p>
          </div>
        </div>

        {/* Outside the scrolling part, beside the button that was pressed: at the end of
            the list it was below the fold, and pressing Install looked like nothing. */}
        {error && (
          <div role="alert" className="mx-4 mt-4 p-3 rounded-lg bg-red-500/10 border border-red-500/20 text-sm text-red-500">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 p-4 border-t border-border">
          <Tooltip content="Close without installing" delayMs={40}>
            <button
              ref={cancelRef}
              type="button"
              onClick={onCancel}
              disabled={installing}
              className="px-3 py-1.5 text-sm rounded-lg hover:bg-muted transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
          </Tooltip>
          <Tooltip content={words.confirmHint} delayMs={40}>
            <button
              type="button"
              onClick={() => onConfirm(extension.permissions)}
              disabled={installing}
              className="px-3 py-1.5 text-sm rounded-lg bg-purple-500 text-white hover:bg-purple-600 transition-colors disabled:opacity-50"
            >
              {installing ? words.busy : words.confirm}
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
