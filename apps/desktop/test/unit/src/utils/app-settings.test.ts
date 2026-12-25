import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultSettings } from '../../../../src/components/settings/types';
import {
  canReadSettings,
  markReadOnOpenOf,
  readAppSettings,
  readUndoSendDelayMs,
  repliesToAllByDefault,
  replaceUnreadableSettings,
  saveSettingsFromScreen,
  saveSettingsPatch,
  RETIRED_SETTINGS,
  settingsForSave,
  SETTINGS_OWNED_ELSEWHERE,
  undoSendDelayMs,
} from '../../../../src/utils/app-settings';

// What breaks if this suite goes red: every setting read outside React. The
// reader runs on the send path, so a throw here is a mail that never leaves —
// and a wrong undo window is either an Undo button that does nothing or a
// message held after the toast has gone.

const stubStorage = (raw: string | null) => {
  vi.stubGlobal('localStorage', {
    getItem: () => {
      if (raw === 'THROW') throw new Error('SecurityError');
      return raw;
    },
    setItem: () => {},
    removeItem: () => {},
  });
};

afterEach(() => vi.unstubAllGlobals());

describe('repliesToAllByDefault', () => {
  // Breaks: an answer meant for one person goes to everybody on the mail, for a
  // user who never chose that, or whose settings could not be read just now.
  it.each([
    [null, false], ['THROW', false], ['{', false], ['{}', false], ['{"defaultReplyBehavior":"reply"}', false],
    ['{"defaultReplyBehavior":true}', false], ['{"defaultReplyBehavior":"REPLYALL"}', false], ['{"defaultReplyBehavior":"replyAll"}', true],
  ])('stored %s: %s', (raw, toAll) => {
    stubStorage(raw);
    expect(repliesToAllByDefault()).toBe(toAll);
  });
});

describe('readAppSettings', () => {
  it('returns the defaults when nothing is stored', () => {
    stubStorage(null);
    expect(readAppSettings()).toEqual(defaultSettings);
  });

  it('merges the stored values over the defaults', () => {
    stubStorage(JSON.stringify({ undoSendDelay: 30 }));
    const settings = readAppSettings();
    expect(settings.undoSendDelay).toBe(30);
    // Regression: a partial blob must not blank every field it omits.
    expect(settings.emailsPerPage).toBe(defaultSettings.emailsPerPage);
  });

  // Regression: this runs while sending. A parse error must degrade to the
  // defaults, never propagate into the send path.
  it('falls back to the defaults on a corrupt blob', () => {
    stubStorage('{not json');
    expect(readAppSettings()).toEqual(defaultSettings);
  });

  it('falls back to the defaults on a non-object blob', () => {
    stubStorage('"a string"');
    expect(readAppSettings()).toEqual(defaultSettings);
  });

  // A denied/unavailable localStorage (private window, blocked site data)
  // throws on access rather than returning null.
  it('falls back to the defaults when localStorage throws', () => {
    stubStorage('THROW');
    expect(readAppSettings()).toEqual(defaultSettings);
  });
});

describe('undoSendDelayMs', () => {
  it('converts the stored seconds to milliseconds', () => {
    expect(undoSendDelayMs(5)).toBe(5000);
    expect(undoSendDelayMs(30)).toBe(30000);
    // A minute-plus window is a supported choice, not an out-of-range value.
    expect(undoSendDelayMs(60)).toBe(60000);
    expect(undoSendDelayMs(300)).toBe(300000);
  });

  // Regression: NaN reaches setTimeout as "fire now", which transmits the mail
  // before the Undo button has rendered — the one thing the window prevents.
  it('falls back to the default for a non-number', () => {
    for (const bad of [undefined, null, 'ten', NaN, Infinity]) {
      expect(undoSendDelayMs(bad)).toBe(defaultSettings.undoSendDelay * 1000);
    }
  });

  it('clamps out-of-range values into the honoured window', () => {
    expect(undoSendDelayMs(0)).toBe(1000);
    expect(undoSendDelayMs(-10)).toBe(1000);
    expect(undoSendDelayMs(9999)).toBe(300000);
  });

  it('rounds a fractional value to whole seconds', () => {
    expect(undoSendDelayMs(7.4)).toBe(7000);
  });
});

describe('readUndoSendDelayMs', () => {
  // Regression: the whole point of the change. The select in Settings wrote
  // this value and nothing read it — 30 seconds behaved exactly like 5.
  it('reads the configured window from the stored settings', () => {
    stubStorage(JSON.stringify({ undoSendDelay: 20 }));
    expect(readUndoSendDelayMs()).toBe(20000);
  });

  it('uses the default window when nothing is stored', () => {
    stubStorage(null);
    expect(readUndoSendDelayMs()).toBe(defaultSettings.undoSendDelay * 1000);
  });
});

describe('settingsForSave', () => {
  const screen = { ...defaultSettings, remoteImageMode: 'safe' as const, maxEmailsPerFolder: 250 };

  // Breaks if a settings screen's Save writes back its stale copy of the
  // remote-image mode (Security → Remote images) or the blocklist section
  // (Security → Blocklists) over what the reader chose there since.
  it('takes every setting owned elsewhere from what is stored now', () => {
    const reputation = { enabled: false, provider: 'local', chosen: true };
    const next = settingsForSave(screen, { remoteImageMode: 'block', reputation, maxEmailsPerFolder: 1000 });
    expect(next.remoteImageMode).toBe('block');
    expect(next.reputation).toEqual(reputation);
    expect(next.maxEmailsPerFolder).toBe(250); // the screen's own edit wins
  });

  // Breaks if the screen's DEFAULT for an owned setting is written as if it
  // were a choice — hiding the legacy `autoLoadRemoteImages` the mode is still
  // read from, or a blocklist section that was never saved.
  it('leaves an owned setting out when nothing is stored for it', () => {
    const next = settingsForSave({ ...screen, reputation: { enabled: true } as never }, { autoLoadRemoteImages: true });
    expect('remoteImageMode' in next).toBe(false);
    expect('reputation' in next).toBe(false);
  });

  // Breaks if an unreadable or non-object stored blob throws, or leaks the
  // screen's stale owned values into the write.
  it('treats an unreadable stored blob as holding none of them', () => {
    for (const stored of [null, undefined, 'junk', 42, ['remoteImageMode']]) {
      const next = settingsForSave(screen, stored);
      for (const key of SETTINGS_OWNED_ELSEWHERE) expect(key in next).toBe(false);
      expect(next.maxEmailsPerFolder).toBe(250);
    }
  });

  // Breaks if a Settings screen that opened before the mirroring choice was made
  // (Settings, AI Settings) puts the old one back with its Save.
  it('keeps the category mirroring choice as it is stored now', () => {
    const next = settingsForSave({ ...screen, categoryLabels: { enabled: true, folderMode: 'copy' } }, { categoryLabels: { enabled: false, folderMode: 'move' } });
    expect(next.categoryLabels).toEqual({ enabled: false, folderMode: 'move' });
  });

  // Breaks if Save writes a legacy `crashReports` back into the blob: main
  // owns the crash-report answer now (CASA L-8), and a stale copy here is
  // what used to overwrite it on every launch.
  it('drops the retired crashReports key a legacy blob carried in', () => {
    const legacyScreen = { ...screen, crashReports: true } as typeof screen;
    const next = settingsForSave(legacyScreen, { crashReports: true, maxEmailsPerFolder: 1000 });
    expect(RETIRED_SETTINGS).toContain('crashReports');
    expect('crashReports' in next).toBe(false);
    expect(next.maxEmailsPerFolder).toBe(250);
  });

  // Breaks if a fresh install's defaults (also what SEED writes) carry a
  // crash-report choice again — "not yet asked" must stay representable.
  it('has no crash-report default in the settings blob', () => {
    expect('crashReports' in defaultSettings).toBe(false);
  });

  // Breaks if the helper mutates the screen's working copy (React state).
  it('does not touch the screen copy it was given', () => {
    const copy = { ...screen };
    settingsForSave(copy, {});
    expect(copy).toEqual(screen);
  });
});

describe('saveSettingsFromScreen', () => {
  const memoryStorage = (initial: string | null) => {
    let value = initial;
    vi.stubGlobal('localStorage', {
      getItem: () => value,
      setItem: (_key: string, next: string) => { value = next; },
      removeItem: () => { value = null; },
    });
    return () => (value === null ? null : JSON.parse(value));
  };

  // Breaks the end-to-end path the Settings and AI Settings screens use.
  it('writes the screen copy with the stored remote-image mode kept', () => {
    const read = memoryStorage(JSON.stringify({ remoteImageMode: 'trusted' }));
    saveSettingsFromScreen({ ...defaultSettings, remoteImageMode: 'always', undoSendDelay: 30 });
    expect(read().remoteImageMode).toBe('trusted');
    expect(read().undoSendDelay).toBe(30);
  });

  // Breaks if a corrupt blob makes Save throw instead of replacing it with the
  // screen's copy (which is what the screen could load: the defaults + edits).
  it('replaces a corrupt stored blob, without a mode it cannot know', () => {
    const read = memoryStorage('{not json');
    saveSettingsFromScreen({ ...defaultSettings, undoSendDelay: 60 });
    expect(read().undoSendDelay).toBe(60);
    expect('remoteImageMode' in read()).toBe(false);
    // Breaks if settings are saved with no mirroring choice at all: the next
    // launch would take them for an older version's and turn mirroring on.
    expect(read().categoryLabels).toEqual({ enabled: false, folderMode: 'copy' });
  });
});

describe('markReadOnOpenOf', () => {
  // Breaks if the update changes what happens to mail for anybody: every older
  // delay did the same (marked at once), and only "Never" asked for something else.
  it('reads the old delay: only "Never" means off', () => {
    for (const seconds of [0, 1, 3, 5, 'x', null, undefined]) expect(markReadOnOpenOf({ markAsReadDelay: seconds })).toBe(true);
    expect(markReadOnOpenOf({ markAsReadDelay: -1 })).toBe(false);
    for (const nothing of [null, undefined, 'text', 7]) expect(markReadOnOpenOf(nothing)).toBe(true);
  });

  // Breaks if a choice made with the new switch is overruled by the old value
  // still lying beside it.
  it('prefers the new switch, and is what readAppSettings answers', () => {
    expect(markReadOnOpenOf({ markReadOnOpen: true, markAsReadDelay: -1 })).toBe(true);
    expect(markReadOnOpenOf({ markReadOnOpen: false, markAsReadDelay: 3 })).toBe(false);
    stubStorage(JSON.stringify({ markAsReadDelay: -1 }));
    expect(readAppSettings().markReadOnOpen).toBe(false);
    stubStorage(JSON.stringify({ markAsReadDelay: 3 }));
    expect(readAppSettings().markReadOnOpen).toBe(true);
  });
});

describe('saveSettingsPatch', () => {
  const storage = (initial: string | null, refuse = false) => {
    let value = initial;
    vi.stubGlobal('localStorage', {
      getItem: () => value,
      setItem: (_key: string, next: string) => {
        if (refuse) throw new Error('QuotaExceededError');
        value = next;
      },
    });
    return () => value;
  };

  // Breaks if storing one choice writes back anything else: a signature, an
  // image mode or a blocklist choice made elsewhere a moment ago would be undone.
  it('writes only what was chosen', () => {
    const read = storage(JSON.stringify({ signature: 'Regards', emailsPerPage: 25, categoryLabels: { enabled: true, folderMode: 'move' }, fromANewerVersion: 1 }));
    expect(saveSettingsPatch({ emailsPerPage: 100 })).toBe(true);
    expect(JSON.parse(read()!)).toEqual({
      signature: 'Regards', emailsPerPage: 100, categoryLabels: { enabled: true, folderMode: 'move' }, fromANewerVersion: 1, markReadOnOpen: true,
    });
  });

  // Breaks if a page that carries a copy of a setting it does not own can write it.
  it('never writes a setting that has its own page', () => {
    const read = storage(JSON.stringify({ remoteImageMode: 'block' }));
    expect(saveSettingsPatch({ ...defaultSettings, remoteImageMode: 'always', undoSendDelay: 30 })).toBe(true);
    expect(JSON.parse(read()!)).toMatchObject({ remoteImageMode: 'block', undoSendDelay: 30 });
    expect(JSON.parse(read()!)).not.toHaveProperty('reputation');
  });

  // Breaks if "Never mark as read" is lost the first time any other setting is
  // changed: the old key goes, and its meaning must be written down first.
  it('turns the old "Never" into the new switch while it writes something else', () => {
    const read = storage(JSON.stringify({ markAsReadDelay: -1, crashReports: true }));
    saveSettingsPatch({ emailsPerPage: 50 });
    const written = JSON.parse(read()!);
    expect(written.markReadOnOpen).toBe(false);
    for (const key of RETIRED_SETTINGS) expect(written).not.toHaveProperty(key);
  });

  // Breaks if a first choice on an empty profile leaves out the mirroring
  // choice: the next launch would take it for an older version's and turn it on.
  it('starts from nothing with mirroring written down as off', () => {
    const read = storage(null);
    expect(saveSettingsPatch({ emailsPerPage: 50 })).toBe(true);
    expect(JSON.parse(read()!)).toEqual({ emailsPerPage: 50, categoryLabels: { enabled: false, folderMode: 'copy' }, markReadOnOpen: true });
  });

  // Breaks if settings that cannot be read are replaced by one choice and
  // nothing else (signatures gone), or a write that failed looks stored.
  it('writes nothing over settings it cannot read, and says so', () => {
    for (const unreadable of ['{broken', '"text"', '[1]', 'null']) {
      const read = storage(unreadable);
      expect(saveSettingsPatch({ emailsPerPage: 50 })).toBe(false);
      expect(read()).toBe(unreadable);
    }
    const full = storage('{}', true);
    expect(saveSettingsPatch({ emailsPerPage: 50 })).toBe(false);
    expect(full()).toBe('{}');
  });

  // Breaks: settings that were damaged once can never be changed again, or the way
  // out of it throws away settings that can still be read.
  it('works again once settings that cannot be read were replaced, and only those are', () => {
    for (const unreadable of ['{broken', '"text"', '[1]', 'null']) {
      const read = storage(unreadable);
      expect(canReadSettings()).toBe(false);
      expect(replaceUnreadableSettings()).toBe(true);
      expect(JSON.parse(read()!)).toEqual(defaultSettings);
      expect(saveSettingsPatch({ emailsPerPage: 50 })).toBe(true);
      expect(readAppSettings().emailsPerPage).toBe(50);
    }
    for (const readable of [null, '{"signature":"Regards"}']) {
      const read = storage(readable);
      expect(canReadSettings()).toBe(true);
      expect(replaceUnreadableSettings()).toBe(true);
      expect(read()).toBe(readable);
    }
  });

  // Breaks: "Saved" although nothing could be written.
  it('says so when the fresh settings cannot be stored either', () => {
    const read = storage('{broken', true);
    expect(replaceUnreadableSettings()).toBe(false);
    expect(read()).toBe('{broken');
    stubStorage('THROW');
    expect(canReadSettings()).toBe(false);
  });
});
