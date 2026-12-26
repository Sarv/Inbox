// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KEYS_WAIT_MS, RECIPIENT_LOOKUP_DEBOUNCE_MS, usePgpCompose, type PgpComposeControls } from '../../../../src/hooks/usePgpCompose';
import { act, fire, render, settle, type Mounted } from '../../../helpers/render';

/**
 * The composer's OpenPGP state over the bridge. What this protects: a WKD
 * lookup (a network request to the recipient's domain) made for a user who
 * never set up encryption; a lookup per keystroke; keys found for an old
 * recipient list being trusted for the new one; and a failed lookup reading
 * as "everyone has a key".
 */
const api = {
  composeDefaults: vi.fn(),
  resolveRecipients: vi.fn(),
  onKeysChanged: vi.fn(),
};
/** What main sends when a key came, changed or went. */
const keyListeners = new Set<() => void>();
const keysChanged = async () => {
  await act(async () => { for (const listener of keyListeners) listener(); });
  await settle();
};

function Probe({ from, recipients, reply = false, restored }: { from?: string; recipients: string[]; reply?: boolean; restored?: { encrypt: boolean; sign: boolean } }) {
  const controls = usePgpCompose(from, recipients, reply, restored);
  latest = controls;
  const { state, toggleEncrypt, toggleSign } = controls;
  return (
    <div data-state={JSON.stringify(state)}>
      <button aria-label="encrypt" onClick={toggleEncrypt} />
      <button aria-label="sign" onClick={toggleSign} />
    </div>
  );
}

let latest: PgpComposeControls;
let mounted: Mounted | null = null;
const stateOf = () => JSON.parse(mounted!.find('[data-state]')!.getAttribute('data-state')!);
const afterDebounce = () => act(async () => {
  await vi.advanceTimersByTimeAsync(RECIPIENT_LOOKUP_DEBOUNCE_MS);
});

const withKey = { hasOwnKey: true, signByDefault: false, autoEncrypt: true };
const key = (email: string) => ({ email, status: 'key', source: 'wkd', fingerprint: 'F' });

beforeEach(() => {
  vi.useFakeTimers();
  api.composeDefaults.mockReset().mockResolvedValue({ success: true, data: withKey });
  api.onKeysChanged.mockReset().mockImplementation((listener: () => void) => { keyListeners.add(listener); return () => keyListeners.delete(listener); });
  api.resolveRecipients.mockReset().mockImplementation(async (emails: string[]) => ({ success: true, data: emails.map(key) }));
  (window as unknown as { electronAPI: unknown }).electronAPI = { pgp: api };
});
afterEach(() => {
  mounted?.unmount();
  mounted = null;
  vi.useRealTimers();
});

describe('usePgpCompose', () => {
  // Breaks: a message to "Doe, Jane" cannot be sent encrypted though she has a key: cut at
  // the comma of her name, she is two people without an address.
  it('looks up the address alone of somebody with a comma in the name', async () => {
    mounted = render(<Probe from="me@x.org" recipients={['"Doe, Jane" <Jane@x.org>', 'b@x.org']} />);
    await settle();
    await afterDebounce();
    expect(api.resolveRecipients).toHaveBeenCalledWith(['b@x.org', 'jane@x.org']);
    expect(stateOf()).toMatchObject({ encrypt: true, missing: [] });
  });

  // Breaks: a composer reopened after a send refused for a locked key comes
  // back with other toggles than the send had (signing off, so the retried
  // send goes out unsigned; or encryption flipped by the defaults).
  it('starts from the toggles a refused send asked for, over the defaults', async () => {
    api.composeDefaults.mockResolvedValue({ success: true, data: { hasOwnKey: true, signByDefault: false, autoEncrypt: true } });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} restored={{ encrypt: false, sign: true }} />);
    await settle();
    await afterDebounce();
    expect(stateOf()).toMatchObject({ encrypt: false, sign: true, request: { encrypt: false, sign: true } });
  });

  // Breaks: auto-encrypt never engages from a real composer.
  it('loads the defaults, looks the recipients up once typing pauses, and encrypts', async () => {
    mounted = render(<Probe from="me@x.org" recipients={['A@x.org', 'a@x.org ', 'b@x.org']} />);
    await settle();
    expect(api.composeDefaults).toHaveBeenCalledWith('me@x.org');
    expect(stateOf()).toMatchObject({ available: true, resolving: true, encrypt: false });
    expect(api.resolveRecipients).not.toHaveBeenCalled();

    await afterDebounce();
    expect(api.resolveRecipients).toHaveBeenCalledWith(['a@x.org', 'b@x.org']);
    expect(stateOf()).toMatchObject({ resolving: false, encrypt: true, request: { encrypt: true, sign: false } });
  });

  // Breaks: the privacy promise — a network key lookup for someone who never set up OpenPGP.
  it('never looks recipients up without a key of your own', async () => {
    api.composeDefaults.mockResolvedValue({ success: true, data: { hasOwnKey: false, signByDefault: false, autoEncrypt: true } });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    expect(api.resolveRecipients).not.toHaveBeenCalled();
    expect(stateOf().available).toBe(false);
    expect(stateOf().request).toBeUndefined();
  });

  // Breaks: a composer with no sender (or a broken bridge) offers toggles that can only fail.
  it('treats no sender, a refused request and a rejected one as "no OpenPGP"', async () => {
    mounted = render(<Probe recipients={['a@x.org']} />);
    await settle();
    expect(api.composeDefaults).not.toHaveBeenCalled();
    expect(stateOf().available).toBe(false);

    api.composeDefaults.mockResolvedValueOnce({ success: false, error: 'x' });
    mounted.rerender(<Probe from="one@x.org" recipients={['a@x.org']} />);
    await settle();
    expect(stateOf().available).toBe(false);

    api.composeDefaults.mockRejectedValueOnce(new Error('bridge gone'));
    mounted.rerender(<Probe from="two@x.org" recipients={['a@x.org']} />);
    await settle();
    expect(stateOf().available).toBe(false);
  });

  // Breaks: a failed lookup reads as "everyone has a key", and auto-encrypt sends what main then refuses.
  it('reads a failed or rejected lookup as nobody having a key', async () => {
    api.resolveRecipients.mockResolvedValueOnce({ success: false, error: 'x' });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    expect(stateOf()).toMatchObject({ encrypt: false, missing: ['a@x.org'] });

    api.resolveRecipients.mockRejectedValueOnce(new Error('offline'));
    mounted.rerender(<Probe from="me@x.org" recipients={['b@x.org']} />);
    await afterDebounce();
    expect(stateOf()).toMatchObject({ encrypt: false, missing: ['b@x.org'] });
  });

  // Breaks: keys found for the old list are trusted for a new recipient who has none.
  it('forgets the keys the moment the recipients change, and looks up once per pause', async () => {
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    expect(stateOf().encrypt).toBe(true);

    mounted.rerender(<Probe from="me@x.org" recipients={['a@x.org', 'b']} />);
    mounted.rerender(<Probe from="me@x.org" recipients={['a@x.org', 'b@x.org']} />);
    expect(stateOf()).toMatchObject({ resolving: true, encrypt: false });
    await afterDebounce();
    expect(api.resolveRecipients).toHaveBeenCalledTimes(2);
    expect(api.resolveRecipients).toHaveBeenLastCalledWith(['a@x.org', 'b@x.org']);
  });

  // Breaks: an empty To field sits on "resolving" for ever.
  it('resolves an empty recipient list at once, without a lookup', async () => {
    mounted = render(<Probe from="me@x.org" recipients={[]} />);
    await settle();
    expect(stateOf()).toMatchObject({ resolving: false, encrypt: false });
    expect(api.resolveRecipients).not.toHaveBeenCalled();
  });

  // Breaks: the toolbar's lock and pen do nothing.
  it('flips encryption and signing from their current state', async () => {
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} reply />);
    await settle();
    expect(stateOf().encrypt).toBe(true);
    fire(mounted.byLabel('encrypt'), 'click');
    fire(mounted.byLabel('sign'), 'click');
    expect(stateOf()).toMatchObject({ encrypt: false, sign: true });
  });
});

describe('a Send that comes before the keys', () => {
  /** Presses Send; `went` is what it was told, null while it waits. */
  const press = () => {
    const send = { went: null as boolean | null };
    act(() => { void latest.settled().then((goAhead) => { send.went = goAhead; }); });
    return send;
  };
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const never = () => new Promise(() => { /* no answer */ });
  beforeEach(() => localStorage.clear());

  // Breaks (gaps-2): Send right after typing the address goes out in the clear
  // although the recipient has a key.
  it('waits for the lookup, and goes on encrypted', async () => {
    let answer = (_: unknown) => { /* set below */ };
    api.resolveRecipients.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    await pass(3_000);
    expect(send.went).toBeNull();
    expect(latest.waiting).toBe('checking');

    await act(async () => answer({ success: true, data: [key('a@x.org')] }));
    await settle();
    expect(send.went).toBe(true);
    expect(latest.waiting).toBeNull();
    expect(stateOf().request).toEqual({ encrypt: true, sign: false });
  });

  // Breaks: a lookup that never answers ends in a plain-text send, or in a Send
  // that hangs without a word.
  it('asks after ten seconds, and again after "Keep waiting"; it never goes by itself', async () => {
    api.resolveRecipients.mockImplementation(never);
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    await pass(0);
    await pass(KEYS_WAIT_MS - 1);
    expect(latest.waiting).toBe('checking');
    await pass(1);
    expect(latest.waiting).toBe('asking');
    await pass(3_600_000);
    expect(send.went).toBeNull();

    act(() => latest.keepWaiting());
    expect(latest.waiting).toBe('checking');
    await pass(KEYS_WAIT_MS);
    expect(latest.waiting).toBe('asking');

    act(() => latest.sendUnencrypted());
    await settle();
    expect(send.went).toBe(true);
    expect(stateOf().request).toEqual({ encrypt: false, sign: false });
  });

  // Breaks: every mail to someone without a key is questioned.
  it('goes on without encryption once it is known that there is no key', async () => {
    api.resolveRecipients.mockResolvedValue({ success: true, data: [{ email: 'a@x.org', status: 'none' }] });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    await afterDebounce();
    await settle();
    expect(send.went).toBe(true);
    expect(stateOf()).toMatchObject({ encrypt: false, missing: ['a@x.org'] });
  });

  const failures = [
    ['main reports it', () => Promise.resolve({ success: true, data: [{ email: 'a@x.org', status: 'unknown' }] })],
    ['the request is refused', () => Promise.resolve({ success: false, error: 'x' })],
    ['the bridge is gone', () => Promise.reject(new Error('gone'))],
  ] as const;

  // Breaks (gaps-2): offline, or with the key server down, "Encrypt
  // automatically" sends in the clear without a word.
  it.each(failures)('asks when the lookup fails twice, and never goes by itself (%s)', async (_name, answer) => {
    api.resolveRecipients.mockImplementation(answer);
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    // It failed while the message was being written: nothing to ask about yet.
    await afterDebounce();
    expect(latest.waiting).toBeNull();
    expect(stateOf()).toMatchObject({ encrypt: false, missing: ['a@x.org'] });

    const send = press();
    await pass(0);
    // Tried again first, and past the five minutes main remembers a failure for.
    expect(api.resolveRecipients.mock.calls).toEqual([[['a@x.org']], [['a@x.org'], true]]);
    expect(latest.waiting).toBe('asking');
    await pass(3_600_000);
    expect(send.went).toBeNull();
    expect(api.resolveRecipients).toHaveBeenCalledTimes(2);

    act(() => latest.sendUnencrypted());
    await settle();
    expect(send.went).toBe(true);
    expect(stateOf().request).toEqual({ encrypt: false, sign: false });
  });

  // Breaks: back online, the message still cannot be sent encrypted.
  it('goes out encrypted when the second try finds the key', async () => {
    api.resolveRecipients.mockResolvedValueOnce({ success: false, error: 'x' });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    const send = press();
    await pass(0);
    expect(send.went).toBe(true);
    expect(stateOf().request).toEqual({ encrypt: true, sign: false });
  });

  // Breaks: "Keep waiting" does nothing, asks again at once, or hammers the
  // recipient's domain.
  it('goes on trying for ten seconds after "Keep waiting", then asks again', async () => {
    api.resolveRecipients.mockResolvedValue({ success: false, error: 'x' });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    const send = press();
    await pass(0);
    api.resolveRecipients.mockClear();

    act(() => latest.keepWaiting());
    for (let i = 0; i < 9; i++) await pass(1_000);
    expect(latest.waiting).toBe('checking');
    expect(api.resolveRecipients.mock.calls.length).toBeGreaterThan(3);
    expect(api.resolveRecipients.mock.calls.length).toBeLessThan(7);
    await pass(1_000);
    // Waited once and nothing came: more waiting is no choice any more, and the address is named.
    expect(latest.waiting).toBe('missing');
    expect(stateOf().missing).toEqual(['a@x.org']);
    expect(send.went).toBeNull();
    act(() => latest.sendUnencrypted());
    await settle();
    expect(send.went).toBe(true);
    expect(stateOf().request).toEqual({ encrypt: false, sign: false });
  });

  // Breaks: back online, "Keep waiting" does not notice the key.
  it('goes out encrypted when a key turns up after "Keep waiting"', async () => {
    api.resolveRecipients.mockResolvedValue({ success: false, error: 'x' });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    const send = press();
    await pass(0);
    expect(latest.waiting).toBe('asking');
    api.resolveRecipients.mockResolvedValue({ success: true, data: [key('a@x.org')] });
    act(() => latest.keepWaiting());
    await pass(0);
    expect(send.went).toBe(true);
    expect(stateOf().encrypt).toBe(true);
  });

  // Breaks (EXT-P3): the composer closes on a message to be encrypted for someone
  // without a key; main refuses it, and the text ends in the Outbox where it
  // cannot be edited.
  describe('encrypted for someone without a key', () => {
    const noKey = { success: true, data: [{ email: 'a@x.org', status: 'none' }] };
    const locked = async () => {
      api.resolveRecipients.mockResolvedValue(noKey);
      mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} reply />);
      await settle();
      await afterDebounce();
      expect(stateOf().encrypt).toBe(true);
      const send = press();
      // Send looks once more before it says that there is no key.
      await pass(0);
      expect(latest.waiting).toBe('missing');
      return send;
    };

    it('asks, and goes without encryption only when told to', async () => {
      const send = await locked();
      await pass(3_600_000);
      expect(send.went).toBeNull();
      expect(latest.plainChosen).toBe(false);
      act(() => latest.sendUnencrypted());
      await settle();
      expect(send.went).toBe(true);
      expect(latest.plainChosen).toBe(true);
      expect(stateOf().request).toEqual({ encrypt: false, sign: false });
    });

    it('drops the send when the user goes back', async () => {
      const send = await locked();
      act(() => latest.cancelSend());
      await settle();
      expect(send.went).toBe(false);
      expect(latest.waiting).toBeNull();
      expect(stateOf().encrypt).toBe(true);
    });

    // The message the user is changing left by itself as soon as the address was out.
    it('does not send by itself when the person is taken out, or the lock is', async () => {
      const send = await locked();
      api.resolveRecipients.mockResolvedValue({ success: true, data: [key('b@x.org')] });
      mounted!.rerender(<Probe from="me@x.org" recipients={['b@x.org']} reply />);
      await afterDebounce();
      await settle();
      expect(send.went).toBe(false);
      expect(latest.waiting).toBeNull();

      const again = await (async () => { api.resolveRecipients.mockResolvedValue(noKey); mounted!.unmount(); return locked(); })();
      act(() => latest.toggleEncrypt());
      await settle();
      expect(again.went).toBe(false);
    });

    // Pressed before the look-up was back, it went to main and was refused there.
    it('waits for the look-up of a message that is to be encrypted', async () => {
      let answer = (_: unknown) => { /* set below */ };
      api.resolveRecipients.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} reply />);
      await settle();
      const send = press();
      await pass(1_000);
      expect(send.went).toBeNull();
      await act(async () => answer(noKey));
      await pass(0);
      expect(latest.waiting).toBe('missing');
      expect(send.went).toBeNull();
    });

    // Breaks (LT-024): "No encryption key could be confirmed" right beside the page that says it was
    // imported, and "Send without encryption" is the nearest way on.
    it('looks once more on Send, and goes out encrypted when the key is there by now', async () => {
      const send = await locked();
      act(() => latest.cancelSend());
      await settle();
      expect(send.went).toBe(false);
      api.resolveRecipients.mockClear().mockResolvedValue({ success: true, data: [key('a@x.org')] });
      const again = press();
      await pass(0);
      expect(again.went).toBe(true);
      expect(stateOf().request).toEqual({ encrypt: true, sign: false });
      expect(api.resolveRecipients.mock.calls).toEqual([[['a@x.org'], true]]);
    });

    // Breaks: each Send for somebody without a key asks for ever, or closes the composer.
    it('asks the user after that one look', async () => {
      await locked();
      api.resolveRecipients.mockClear();
      await pass(60_000);
      expect(api.resolveRecipients).not.toHaveBeenCalled();
      expect(latest.waiting).toBe('missing');
    });

    // Breaks: the message leaves by itself as soon as a key arrives, while the user is being asked.
    it('takes the question away when the key arrives, and sends nothing by itself', async () => {
      const send = await locked();
      api.resolveRecipients.mockResolvedValue({ success: true, data: [key('a@x.org')] });
      await keysChanged();
      expect(latest.waiting).toBeNull();
      expect(send.went).toBe(false);
      expect(stateOf()).toMatchObject({ encrypt: true, missing: [] });
    });
  });

  describe('keys that change while the composer is open', () => {
    const none = { success: true, data: [{ email: 'a@x.org', status: 'none' }] };

    // Breaks (LT-024): a key imported or received meanwhile is not used, and an automatic
    // encryption stays off until the composer is closed and opened again.
    it('looks its recipients up again, without a moment of "looking up"', async () => {
      api.resolveRecipients.mockResolvedValue(none);
      mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
      await settle();
      await afterDebounce();
      expect(stateOf()).toMatchObject({ encrypt: false, missing: ['a@x.org'] });
      let answer = (_: unknown) => { /* set below */ };
      api.resolveRecipients.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      await keysChanged();
      expect(stateOf()).toMatchObject({ resolving: false, missing: ['a@x.org'] });
      await act(async () => answer({ success: true, data: [key('a@x.org')] }));
      await settle();
      expect(stateOf()).toMatchObject({ encrypt: true, missing: [] });
      mounted.unmount();
      expect(keyListeners.size).toBe(0);
    });

    // Breaks: a first sync that teaches key after key throws away the answer of a slow server
    // again and again; or the change that came during the look-up is never looked at.
    it('lets a look-up under way finish, then looks once more', async () => {
      let answer = (_: unknown) => { /* set below */ };
      api.resolveRecipients.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValue({ success: true, data: [key('a@x.org')] });
      mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
      await settle();
      await afterDebounce();
      for (let i = 0; i < 5; i++) await keysChanged();
      expect(api.resolveRecipients).toHaveBeenCalledTimes(1);
      await act(async () => answer(none));
      await pass(0);
      expect(api.resolveRecipients).toHaveBeenCalledTimes(2);
      expect(stateOf().encrypt).toBe(true);
    });

    // Breaks: a key of one's own made meanwhile shows no lock; one that was removed leaves a lock
    // that can only fail; or a read that failed counts as "no key".
    it('follows the sender\'s own key as well', async () => {
      api.composeDefaults.mockResolvedValue({ success: true, data: { ...withKey, hasOwnKey: false } });
      mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
      await settle();
      expect(stateOf().available).toBe(false);
      api.composeDefaults.mockResolvedValue({ success: true, data: withKey });
      await keysChanged();
      await afterDebounce();
      expect(stateOf()).toMatchObject({ available: true, encrypt: true });
      api.composeDefaults.mockResolvedValueOnce({ success: false, error: 'x' }).mockRejectedValueOnce(new Error('gone'));
      await keysChanged();
      await keysChanged();
      expect(stateOf().available).toBe(true);
    });

    // Breaks: the recipients of somebody who never set up encryption are looked up on the network.
    it('looks nobody up without a key of the sender\'s own', async () => {
      api.composeDefaults.mockResolvedValue({ success: true, data: { ...withKey, hasOwnKey: false } });
      mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
      await settle();
      await keysChanged();
      await afterDebounce();
      expect(api.resolveRecipients).not.toHaveBeenCalled();
    });
  });

  // Breaks: a lookup that gives up while the question is on screen answers it.
  it('leaves the question open when the lookup gives up later', async () => {
    let giveUp = (_: unknown) => { /* set below */ };
    api.resolveRecipients.mockReturnValue(new Promise((resolve) => { giveUp = resolve; }));
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    await pass(0);
    await pass(KEYS_WAIT_MS);
    expect(latest.waiting).toBe('asking');
    await act(async () => giveUp({ success: true, data: [{ email: 'a@x.org', status: 'unknown' }] }));
    await pass(20_000);
    expect(latest.waiting).toBe('asking');
    expect(send.went).toBeNull();
  });

  // Breaks: while one slow lookup still runs, "Keep waiting" throws its answer
  // away and starts over, so a slow server's key is never used.
  it('takes the answer of a slow lookup after "Keep waiting"', async () => {
    let answer = (_: unknown) => { /* set below */ };
    api.resolveRecipients.mockResolvedValueOnce({ success: false, error: 'x' })
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    await afterDebounce();
    const send = press();
    await pass(0);
    await pass(KEYS_WAIT_MS);
    act(() => latest.keepWaiting());
    await pass(3_000);
    expect(api.resolveRecipients).toHaveBeenCalledTimes(2);
    await act(async () => answer({ success: true, data: [key('a@x.org')] }));
    await settle();
    expect(send.went).toBe(true);
    expect(stateOf().encrypt).toBe(true);
  });

  // Breaks: an address without a key of its own (another From) has the
  // recipients looked up on the network.
  it('looks nothing up again while the sender has no key', async () => {
    api.resolveRecipients.mockResolvedValue({ success: false, error: 'x' });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} reply restored={{ encrypt: false, sign: false }} />);
    await settle();
    await afterDebounce();
    act(() => fire(mounted!.byLabel('encrypt'), 'click'));
    api.composeDefaults.mockImplementation(never);
    mounted.rerender(<Probe from="other@x.org" recipients={['a@x.org']} reply restored={{ encrypt: false, sign: false }} />);
    const send = press();
    await pass(5_000);
    expect(latest.waiting).toBe('checking');
    expect(send.went).toBeNull();
    expect(api.resolveRecipients).toHaveBeenCalledTimes(1);
  });

  // Breaks: settings that could not be read count as "no key": an encrypted
  // conversation is answered in the clear.
  it('keeps asking for defaults that could not be read, and waits for them', async () => {
    api.composeDefaults.mockResolvedValueOnce({ success: false, error: 'x' }).mockRejectedValueOnce(new Error('bridge gone'));
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} reply />);
    await settle();
    expect(stateOf()).toMatchObject({ unsettled: true, meantEncrypted: true });
    const send = press();
    await pass(2_000);
    expect(send.went).toBeNull();
    await pass(4_000);
    await settle();
    expect(api.composeDefaults).toHaveBeenCalledTimes(3);
    // To be encrypted now, so the keys of its people come next.
    await afterDebounce();
    await settle();
    expect(send.went).toBe(true);
    expect(stateOf()).toMatchObject({ encrypt: true, meantEncrypted: false });
    // Read once, they are not asked for again.
    await pass(10_000);
    expect(api.composeDefaults).toHaveBeenCalledTimes(3);
  });

  // Breaks: a composer left open over a keyring that cannot be read fills app.log
  // with a refusal every two seconds, or stops asking for good.
  it('asks less and less often, but never stops', async () => {
    api.composeDefaults.mockResolvedValue({ success: false, error: 'x' });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    for (let i = 0; i < 60; i++) await pass(60_000);
    expect(api.composeDefaults.mock.calls.length).toBeGreaterThan(55);
    expect(api.composeDefaults.mock.calls.length).toBeLessThan(70);
  });

  // Breaks: people who do not use automatic encryption wait for every Send,
  // or for settings that cannot be read.
  it('never delays anyone without automatic encryption', async () => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ pgpAutoEncrypt: false }));
    api.composeDefaults.mockImplementation(never);
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    await settle();
    expect(send.went).toBe(true);
    expect(latest.waiting).toBeNull();
  });

  // Breaks: no key of their own, yet each Send waits for a lookup that is never made.
  it('never delays someone without a key', async () => {
    api.composeDefaults.mockResolvedValue({ success: true, data: { hasOwnKey: false, signByDefault: false, autoEncrypt: true } });
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    await settle();
    expect(send.went).toBe(true);
  });

  // Breaks: a message closed and kept as a draft goes out all the same when the answer comes.
  it('is off when the composer closes', async () => {
    api.resolveRecipients.mockImplementation(never);
    mounted = render(<Probe from="me@x.org" recipients={['a@x.org']} />);
    await settle();
    const send = press();
    mounted.unmount();
    mounted = null;
    await pass(0);
    expect(send.went).toBe(false);
  });
});
