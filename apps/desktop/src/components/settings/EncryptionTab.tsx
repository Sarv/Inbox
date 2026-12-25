import { PGP_FAILURE_MESSAGE, type PgpFlowCode } from '@sarvinbox/core/pgp-failure';
import { KeyRound, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';

import type { PgpIpcResult } from '../../../electron/ipc/pgp-handlers';
import { newPassphraseProblem } from '../../config/pgp-passphrase';
import { useSecureStorageStatus } from '../../hooks/useSecureStorageStatus';
import { useUnsavedText } from '../../hooks/useUnsavedText';
import { useEmailStore } from '../../store/email-store';
import { credentialStoreProtection } from '../../utils/secure-storage-status';
import { useConfirm } from '../ConfirmDialog';

import {
  IMPORT_PASSPHRASE_HINT,
  UNLOCK_HINT,
  canConfirmKey,
  confirmKeyQuestion,
  keyAddressChoices,
  keySourceLabel,
  keyWarnings,
  localDate,
  protectionText,
  shortFingerprint,
  type ContactKeySummary,
  type OwnKeySummary,
} from './encryption-view';
import type { AppSettings } from './types';

interface EncryptionTabProps {
  settings: AppSettings;
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => void;
}

/**
 * What came of an action, shown where it was started: a section, or the key
 * whose button was pressed. `page` is the state of the page itself.
 */
type NoticePlace = 'page' | 'own-keys' | 'create' | 'import' | 'contact-keys' | 'import-contact' | `own:${string}` | `contact:${string}`;
type Notice = { place: NoticePlace; text: string; tone: 'success' | 'error' };
type BridgeResult<T> = PgpIpcResult<T>;

/** Which passphrase form is open, for which key. One at a time. */
type KeyAction = { fingerprint: string; kind: 'unlock' | 'backup' } | null;

const SECTION_TITLE = 'text-sm font-semibold mb-4 text-muted-foreground uppercase tracking-wider';
const INPUT = 'w-full px-3 py-2 text-sm rounded-md border border-border bg-background';
const BUTTON = 'px-3 py-1.5 text-sm rounded-md border border-border hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed';
const PRIMARY = 'px-3 py-1.5 text-sm rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed';

export function EncryptionTab({ settings, updateSetting }: EncryptionTabProps) {
  const pgp = window.electronAPI.pgp;
  const accounts = useEmailStore((s) => s.accounts);
  const { confirm, confirmDialog } = useConfirm();
  const [keychain, setKeychain] = useState<boolean | null>(null);
  const { status: storageStatus, retry: retryStorageStatus } = useSecureStorageStatus();
  const [ownKeys, setOwnKeys] = useState<OwnKeySummary[] | null>(null);
  const [contactKeys, setContactKeys] = useState<ContactKeySummary[] | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [keyAction, setKeyAction] = useState<KeyAction>(null);
  // Set when main answered `passphrase-required`: the create form then asks
  // for one even if the keychain check said none was needed, and the import
  // form says a passphrase is needed.
  const [createNeedsPassphrase, setCreateNeedsPassphrase] = useState(false);
  const [importNeedsPassphrase, setImportNeedsPassphrase] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [status, own, contacts] = await Promise.all([pgp.status(), pgp.listOwnKeys(), pgp.listContactKeys()]);
      setKeychain(status.success ? status.data.keychainAvailable : null);
      // A list that could not be read again is not an empty one: what is on screen stays.
      setOwnKeys((shown) => (own.success ? own.data : shown ?? []));
      setContactKeys((shown) => (contacts.success ? contacts.data : shown ?? []));
      const failed = [own, contacts].find((result) => !result.success);
      if (failed && !failed.success) setNotice({ place: 'page', text: failed.error, tone: 'error' });
    } catch {
      // A rejected bridge: the one OpenPGP sentence, never the rejection's text.
      setOwnKeys((shown) => shown ?? []);
      setContactKeys((shown) => shown ?? []);
      setNotice({ place: 'page', text: PGP_FAILURE_MESSAGE, tone: 'error' });
    }
  }, [pgp]);

  useEffect(() => {
    void reload();
  }, [reload]);
  // A mail can bring a key while the page is open.
  useEffect(() => pgp.onKeysChanged?.(() => void reload()), [pgp, reload]);

  /**
   * Run one bridge call: busy while it runs, its error or success said at
   * `place` (a success at `donePlace`, for a key that is gone by then), then
   * refresh. A failure shows main's sentence as it came
   * (PGP_FAILURE_MESSAGE for every OpenPGP cause), and a prompt code goes to
   * `onPrompt` so the caller can open what it asks for.
   */
  const run = async <T,>(
    place: NoticePlace,
    task: () => Promise<BridgeResult<T>>,
    success: (data: T) => string | null,
    onPrompt?: (code: PgpFlowCode) => void,
    donePlace: NoticePlace = place,
  ): Promise<boolean> => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await task();
      if (!result.success) {
        setNotice({ place, text: result.error, tone: 'error' });
        if (result.code) onPrompt?.(result.code);
        return false;
      }
      const text = success(result.data);
      if (text) setNotice({ place: donePlace, text, tone: 'success' });
      await Promise.all([reload(), retryStorageStatus()]);
      return true;
    } catch {
      setNotice({ place, text: PGP_FAILURE_MESSAGE, tone: 'error' });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const noticeAt = (place: NoticePlace) => notice?.place === place && <NoticeLine notice={notice} />;

  const savedText = (what: string) => (data: { saved: boolean; filePath?: string }) =>
    data.saved ? `${what} saved to ${data.filePath}` : null;

  const deleteOwn = async (key: OwnKeySummary) => {
    const yes = await confirm({
      title: 'Delete this key?',
      message: `Mail encrypted to ${key.email} with this key can no longer be read here. Back it up first if you might need it.`,
      confirmLabel: 'Delete key',
    });
    if (yes) await run(`own:${key.fingerprint}`, () => pgp.deleteOwnKey(key.fingerprint), () => 'Key deleted', undefined, 'own-keys');
  };

  const deleteContact = async (key: ContactKeySummary) => {
    const yes = await confirm({ title: 'Remove this key?', message: `You will no longer encrypt to ${key.email} with it.`, confirmLabel: 'Remove' });
    if (yes) await run(contactPlace(key), () => pgp.deleteContactKey(key.email, key.fingerprint), () => 'Key removed', undefined, 'contact-keys');
  };

  const confirmContact = async (key: ContactKeySummary) => {
    const same = await confirm({
      title: 'Is this really their key?', message: confirmKeyQuestion(key), confirmLabel: 'It is the same', destructive: false,
    });
    if (same) await run(contactPlace(key), () => pgp.confirmContactKey(key.email, key.fingerprint), () => 'Key confirmed');
  };

  const submitKeyAction = async ({ fingerprint, kind }: NonNullable<KeyAction>, passphrase: string) => {
    // A failed unlock keeps its form open for another try; a backup of a key
    // that is locked this session swaps to the unlock form.
    const done =
      kind === 'unlock'
        ? await run(`own:${fingerprint}`, () => pgp.unlock(fingerprint, passphrase), () => 'Key unlocked until you quit')
        : await run(`own:${fingerprint}`, () => pgp.exportOwnKey(fingerprint, passphrase), savedText('Backup'), (code) => {
            if (code === 'locked') setKeyAction({ fingerprint, kind: 'unlock' });
          });
    if (done) setKeyAction(null);
  };

  return (
    <div className="w-full min-w-0 space-y-6">
      {confirmDialog}

      <p className="max-w-2xl text-sm text-muted-foreground">
        <span className="font-medium text-foreground">Most people do not need this page.</span> Here you can lock a message so
        that only the person you write to can open it, not even the mail servers it passes through, and sign your mail to prove
        that it comes from you. The other person needs a program that does the same (OpenPGP).
      </p>

      {noticeAt('page')}

      {keychain === false && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
          This computer cannot protect saved keys just now, so a new key needs a passphrase of its own. You are asked for it once each time you start Sarv Inbox.
        </div>
      )}

      <Section title="Your keys">
        {ownKeys === null ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading keys" />
        ) : ownKeys.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            You have no OpenPGP key yet. Create one below, or import one you already use elsewhere.
          </p>
        ) : (
          <ul className="space-y-3">
            {ownKeys.map((key) => (
              <li key={key.fingerprint} data-own-key={key.fingerprint} className="rounded-md border border-border p-3 space-y-2">
                <KeyHeading email={key.email} fingerprint={key.fingerprint} warnings={keyWarnings(key)} />
                <div className="text-xs text-muted-foreground">
                  Created {localDate(key.createdAt)}
                  {key.expiresAt ? ` · expires ${localDate(key.expiresAt)}` : ''} · {protectionText(key.protection, credentialStoreProtection(storageStatus, 'pgp-keys'))}
                </div>
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input
                    type="checkbox"
                    checked={key.signByDefault}
                    disabled={busy}
                    onChange={(event) => void run(`own:${key.fingerprint}`, () => pgp.setSignByDefault(key.fingerprint, event.target.checked), () => null)}
                  />
                  Sign messages from {key.email} by default
                </label>
                <div className="flex flex-wrap gap-2">
                  {!key.unlocked && (
                    <button type="button" className={BUTTON} disabled={busy} onClick={() => setKeyAction({ fingerprint: key.fingerprint, kind: 'unlock' })}>
                      Unlock
                    </button>
                  )}
                  <button type="button" className={BUTTON} disabled={busy} onClick={() => void run(`own:${key.fingerprint}`, () => pgp.exportPublicKey(key.fingerprint), savedText('Public key'))}>
                    Export public key
                  </button>
                  <button type="button" className={BUTTON} disabled={busy} onClick={() => setKeyAction({ fingerprint: key.fingerprint, kind: 'backup' })}>
                    Back up secret key
                  </button>
                  <button type="button" className={`${BUTTON} text-destructive`} disabled={busy} onClick={() => void deleteOwn(key)}>
                    Delete
                  </button>
                </div>
                {keyAction?.fingerprint === key.fingerprint && (
                  <PassphraseForm
                    // A new form per kind: the backup passphrase typed so far must not become the unlock attempt.
                    key={keyAction.kind}
                    label={keyAction.kind === 'unlock' ? 'Passphrase of this key' : 'Passphrase for the backup file'}
                    hint={keyAction.kind === 'backup' ? 'The backup is protected by this passphrase. Keep it somewhere safe.' : UNLOCK_HINT}
                    chooseNew={keyAction.kind === 'backup'}
                    submitLabel={keyAction.kind === 'unlock' ? 'Unlock' : 'Save backup'}
                    busy={busy}
                    onSubmit={(passphrase) => submitKeyAction(keyAction, passphrase)}
                    onCancel={() => setKeyAction(null)}
                  />
                )}
                {noticeAt(`own:${key.fingerprint}`)}
              </li>
            ))}
          </ul>
        )}
        {noticeAt('own-keys')}
      </Section>

      <Section title="Create a key">
        <CreateKeyForm
          addresses={keyAddressChoices(accounts)}
          needsPassphrase={keychain === false || createNeedsPassphrase}
          busy={busy}
          onCreate={(input) =>
            run(
              'create',
              () => pgp.generateKey(input),
              (key) => `Created a key for ${key.email}`,
              (code) => {
                if (code === 'passphrase-required') setCreateNeedsPassphrase(true);
              },
            )
          }
        />
        {noticeAt('create')}
      </Section>

      <Section title="Import your key">
        <ArmoredImportForm
          question="I already have a key from another program"
          what="your private key"
          withPassphrase
          passphraseHint={importNeedsPassphrase ? IMPORT_PASSPHRASE_HINT : undefined}
          busy={busy}
          onImport={(armored, passphrase) =>
            run(
              'import',
              () => pgp.importOwnKey(armored, passphrase),
              (keys) => {
                setImportNeedsPassphrase(false);
                return `Imported ${keys.length === 1 ? 'your key' : `${keys.length} keys`}`;
              },
              (code) => {
                if (code === 'passphrase-required') setImportNeedsPassphrase(true);
              },
            )
          }
        />
        {noticeAt('import')}
      </Section>

      <Section title="Other people's keys">
        {contactKeys && contactKeys.length > 0 ? (
          <ul className="space-y-2 mb-4">
            {contactKeys.map((key) => (
              <li key={contactPlace(key)} data-contact-key={key.fingerprint} className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border p-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <KeyHeading email={key.email} fingerprint={key.fingerprint} warnings={keyWarnings(key)} />
                  <div className="text-xs text-muted-foreground">
                    {keySourceLabel(key.source)} · last seen {localDate(key.lastSeen)}
                  </div>
                </div>
                <div className="flex shrink-0 gap-2">
                  {canConfirmKey(key.source) && (
                    <button type="button" className={BUTTON} disabled={busy} onClick={() => void confirmContact(key)}>
                      Confirm…
                    </button>
                  )}
                  <button type="button" className={`${BUTTON} text-destructive`} disabled={busy} onClick={() => void deleteContact(key)}>
                    Remove
                  </button>
                </div>
                {noticeAt(contactPlace(key))}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground mb-4">
            No keys yet. Keys arrive on their own from mail that carries them, or you can import one.
          </p>
        )}
        {noticeAt('contact-keys')}
        <ArmoredImportForm
          question="Someone gave me their key"
          what="a public key"
          busy={busy}
          onImport={(armored) =>
            run('import-contact', () => pgp.importContactKeys(armored), (keys) => `Imported ${keys.length === 1 ? `a key for ${keys[0]?.email}` : `${keys.length} keys`}`)
          }
        />
        {noticeAt('import-contact')}
      </Section>

      <Section title="Finding keys" last>
        <div className="space-y-3">
          <SettingToggle
            checked={settings.pgpAutoEncrypt}
            onChange={(on) => updateSetting('pgpAutoEncrypt', on)}
            title="Encrypt automatically"
            detail="Turn encryption on by itself when every recipient has a key. You can still switch it off for one message."
          />
          <SettingToggle
            checked={settings.pgpWkdLookup}
            onChange={(on) => updateSetting('pgpWkdLookup', on)}
            title="Ask the recipient's mail domain for their key"
            detail="Their mail provider may publish it (Web Key Directory). It already receives your mail, so it learns nothing new."
          />
          <SettingToggle
            checked={settings.pgpKeyserverLookup}
            onChange={(on) => updateSetting('pgpKeyserverLookup', on)}
            title="Search keys.openpgp.org"
            detail="A public key server run by a third party. It learns which addresses you look up — that is, who you write to."
          />
        </div>
      </Section>
    </div>
  );
}

/** One person can have several keys, and one key several addresses: a row is both together. */
const contactPlace = (key: ContactKeySummary): `contact:${string}` => `contact:${key.email}\u0000${key.fingerprint}`;

function NoticeLine({ notice }: { notice: Notice }) {
  return (
    <div
      role={notice.tone === 'error' ? 'alert' : 'status'}
      className={`mt-3 w-full rounded-md border px-3 py-2 text-sm break-words ${
        notice.tone === 'error'
          ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-900/20 dark:text-red-200'
          : 'border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-200'
      }`}
    >
      {notice.text}
    </div>
  );
}

function Section({ title, last = false, children }: { title: string; last?: boolean; children: ReactNode }) {
  return (
    <div className={last ? 'pb-6' : 'border-b border-border pb-6'}>
      <h3 className={SECTION_TITLE}>{title}</h3>
      {children}
    </div>
  );
}

function KeyHeading({ email, fingerprint, warnings }: { email: string; fingerprint: string; warnings: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <KeyRound className="h-4 w-4 text-muted-foreground" aria-hidden />
      <span className="font-medium break-all">{email}</span>
      <code className="text-xs text-muted-foreground">{shortFingerprint(fingerprint)}</code>
      {warnings.map((warning) => (
        <span key={warning} className="rounded px-1.5 py-0.5 text-xs bg-amber-500/15 text-amber-700 dark:text-amber-300">
          {warning}
        </span>
      ))}
    </div>
  );
}

function SettingToggle({ checked, onChange, title, detail }: { checked: boolean; onChange: (on: boolean) => void; title: string; detail: string }) {
  return (
    <label className="flex items-start gap-3 cursor-pointer py-2">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="w-4 h-4 mt-0.5" />
      <div>
        <div className="font-medium">{title}</div>
        <div className="text-sm text-muted-foreground">{detail}</div>
      </div>
    </label>
  );
}

/**
 * A new passphrase, typed twice: a slip in the only field makes the key, or the
 * backup meant to save it, useless, and nobody finds out before it is needed.
 */
function NewPassphraseFields(props: {
  label: string;
  passphrase: string;
  repeated: string;
  onChange: (passphrase: string, repeated: string) => void;
  autoFocus?: boolean;
}) {
  const problem = newPassphraseProblem(props.passphrase, props.repeated);
  return (
    <>
      <input type="password" autoComplete="new-password" aria-label={props.label} placeholder={props.label} value={props.passphrase} onChange={(event) => props.onChange(event.target.value, props.repeated)} className={INPUT} autoFocus={props.autoFocus} />
      <input type="password" autoComplete="new-password" aria-label="Repeat the passphrase" placeholder="Repeat the passphrase" value={props.repeated} onChange={(event) => props.onChange(props.passphrase, event.target.value)} className={INPUT} />
      <p data-passphrase-rule className="text-xs text-muted-foreground">
        {problem ?? 'The two passphrases are the same.'} Nobody can reset it for you.
      </p>
    </>
  );
}

function PassphraseForm(props: {
  label: string;
  hint?: string;
  /** The passphrase is being chosen, not entered: ask twice, and for a long enough one. */
  chooseNew: boolean;
  submitLabel: string;
  busy: boolean;
  onSubmit: (passphrase: string) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [passphrase, setPassphrase] = useState('');
  const [repeated, setRepeated] = useState('');
  const ready = props.chooseNew ? !newPassphraseProblem(passphrase, repeated) : !!passphrase;
  useUnsavedText(props.chooseNew && !!(passphrase || repeated));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) void props.onSubmit(passphrase);
  };
  return (
    <form onSubmit={submit} className="space-y-2">
      {props.chooseNew ? (
        <NewPassphraseFields
          label={props.label}
          passphrase={passphrase}
          repeated={repeated}
          onChange={(first, second) => {
            setPassphrase(first);
            setRepeated(second);
          }}
          autoFocus
        />
      ) : (
        <input type="password" aria-label={props.label} placeholder={props.label} value={passphrase} onChange={(event) => setPassphrase(event.target.value)} className={INPUT} autoFocus />
      )}
      {props.hint && <p className="text-xs text-muted-foreground">{props.hint}</p>}
      <div className="flex gap-2">
        <button type="submit" className={PRIMARY} disabled={props.busy || !ready}>
          {props.submitLabel}
        </button>
        <button type="button" className={BUTTON} onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function CreateKeyForm(props: {
  addresses: string[];
  needsPassphrase: boolean;
  busy: boolean;
  onCreate: (input: { name: string; email: string; passphrase?: string }) => Promise<boolean>;
}) {
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [repeated, setRepeated] = useState('');
  const chosen = email || props.addresses[0] || '';
  const ready = !!chosen && (!props.needsPassphrase || !newPassphraseProblem(passphrase, repeated));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    const created = await props.onCreate({ name, email: chosen, passphrase: props.needsPassphrase ? passphrase : undefined });
    if (created) {
      setName('');
      setPassphrase('');
      setRepeated('');
    }
  };
  useUnsavedText(!!(name.trim() || passphrase || repeated));
  if (props.addresses.length === 0) {
    return <p className="text-sm text-muted-foreground">Add an account first — a key is made for one of your addresses.</p>;
  }
  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-3">
      <select aria-label="Address for the key" value={chosen} onChange={(event) => setEmail(event.target.value)} className={INPUT}>
        {props.addresses.map((address) => (
          <option key={address} value={address}>
            {address}
          </option>
        ))}
      </select>
      <input aria-label="Your name (optional)" placeholder="Your name (optional)" value={name} onChange={(event) => setName(event.target.value)} className={INPUT} />
      {props.needsPassphrase && (
        <NewPassphraseFields
          label="Passphrase for the new key"
          passphrase={passphrase}
          repeated={repeated}
          onChange={(first, second) => {
            setPassphrase(first);
            setRepeated(second);
          }}
        />
      )}
      <button type="submit" className={PRIMARY} disabled={props.busy || !ready}>
        {props.busy ? 'Working…' : 'Create key'}
      </button>
    </form>
  );
}

function ArmoredImportForm(props: {
  /** When it is for the user: the form stays closed until they say so. */
  question: string;
  what: string;
  withPassphrase?: boolean;
  /** Fixed guidance under the passphrase field, shown once main asked for a passphrase. */
  passphraseHint?: string;
  busy: boolean;
  onImport: (armored: string, passphrase?: string) => Promise<boolean>;
}) {
  const [armored, setArmored] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [fileError, setFileError] = useState<string | null>(null);
  useUnsavedText(!!(armored.trim() || passphrase));
  const pickFile = async (file: File | undefined) => {
    setFileError(null);
    if (!file) return;
    try {
      setArmored(await file.text());
    } catch {
      setFileError('This file could not be read. Choose it again, or paste the key.');
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!armored.trim()) return;
    const imported = await props.onImport(armored, props.withPassphrase && passphrase ? passphrase : undefined);
    if (imported) {
      setArmored('');
      setPassphrase('');
    }
  };
  return (
    <details>
      <summary className="w-fit cursor-pointer text-sm text-primary">{props.question}</summary>
      <form onSubmit={(event) => void submit(event)} className="mt-3 space-y-3">
        <textarea
          aria-label={`Paste ${props.what}`}
          placeholder={`Paste ${props.what} (-----BEGIN PGP …)`}
          value={armored}
          onChange={(event) => setArmored(event.target.value)}
          rows={4}
          spellCheck={false}
          className={`${INPUT} font-mono text-xs`}
        />
        {/* The label is the button: the browser's own file control names no file it has read. */}
        <label className={`${BUTTON} relative block w-fit cursor-pointer focus-within:ring-2 focus-within:ring-ring`}>
          Choose a file…
          <input
            type="file"
            aria-label={`Choose a file with ${props.what}`}
            accept=".asc,.txt,.key,.pgp,.gpg"
            onChange={(event) => { void pickFile(event.target.files?.[0]); event.target.value = ''; }}
            className="sr-only"
          />
        </label>
        {fileError && <p className="text-sm text-destructive">{fileError}</p>}
        {props.withPassphrase && (
          <input type="password" aria-label="Its passphrase, if it has one" placeholder="Its passphrase, if it has one" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} className={INPUT} />
        )}
        {props.withPassphrase && props.passphraseHint && (
          <p data-passphrase-hint className="text-xs text-amber-700 dark:text-amber-300">
            {props.passphraseHint}
          </p>
        )}
        <button type="submit" className={PRIMARY} disabled={props.busy || !armored.trim()}>
          Import
        </button>
      </form>
    </details>
  );
}
