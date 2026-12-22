// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PasswordNotSavedBanner } from '../../../../src/components/PasswordNotSavedBanner';
import { cleanup, fire, render, settle } from '../../../helpers/render';

// What breaks if this file fails: a password the vault
// refused is lost at the next launch and nothing on screen said so — or the
// banner names the wrong account, cannot retry, or outlives the account.

const state: Record<string, unknown> = {};
vi.mock('../../../../src/store/email-store', () => ({
  useEmailStore: (select?: (s: Record<string, unknown>) => unknown) => (select ? select(state) : state),
}));

const entry = (accountId: string, kind: 'imap' | 'smtp' = 'imap', detail: string | null = null) => ({ accountId, kind, detail, adding: false });
const tryAgain = (view: ReturnType<typeof render>) => view.all('button').find((b) => /Try again|Saving/.test(b.textContent ?? '')) ?? null;

beforeEach(() => {
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, {
    accounts: [{ id: 'acct-a', email: 'a@x.com' }, { id: 'acct-b', email: 'b@y.com' }],
    secretsNotSaved: [],
    retrySecretSaves: vi.fn(async () => true),
    dismissSecretsNotSaved: vi.fn(),
  });
});
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('PasswordNotSavedBanner', () => {
  it('shows nothing while every password is saved', () => {
    const view = render(<PasswordNotSavedBanner />);
    expect(view.container.textContent).toBe('');
  });

  it('names the account and what happens next', () => {
    state.secretsNotSaved = [entry('acct-a')];
    const view = render(<PasswordNotSavedBanner />);
    expect(view.container.textContent).toContain('The password for a@x.com could not be saved on this device.');
    expect(view.container.textContent).toContain('It works until Sarv Inbox quits, then you will be asked for it again.');
  });

  it("says which password, gives main's reason, and counts the others", () => {
    state.secretsNotSaved = [entry('acct-b', 'smtp', 'macOS Keychain is unavailable.'), entry('acct-a')];
    const view = render(<PasswordNotSavedBanner />);
    expect(view.container.textContent).toContain('The sending password for b@y.com could not be saved');
    expect(view.container.textContent).toContain('macOS Keychain is unavailable.');
    expect(view.container.textContent).toContain('One more password was not saved either.');
  });

  // An account removed (or an add rolled back) has nothing left to save.
  it('says nothing about an account that is gone', () => {
    state.secretsNotSaved = [entry('acct-gone')];
    const view = render(<PasswordNotSavedBanner />);
    expect(view.container.textContent).toBe('');
  });

  it('tries again, and can be dismissed', async () => {
    state.secretsNotSaved = [entry('acct-a')];
    const view = render(<PasswordNotSavedBanner />);
    fire(tryAgain(view), 'click');
    await settle();
    expect(state.retrySecretSaves).toHaveBeenCalledOnce();
    fire(view.byLabel('Dismiss'), 'click');
    expect(state.dismissSecretsNotSaved).toHaveBeenCalledOnce();
  });

  // A slow retry is not sent twice by a second click.
  it('cannot be retried again while a retry is running', async () => {
    let finish!: (saved: boolean) => void;
    state.retrySecretSaves = vi.fn(() => new Promise<boolean>((done) => { finish = done; }));
    state.secretsNotSaved = [entry('acct-a')];
    const view = render(<PasswordNotSavedBanner />);
    fire(tryAgain(view), 'click');
    await settle();
    expect(tryAgain(view)?.textContent).toContain('Saving');
    expect((tryAgain(view) as HTMLButtonElement).disabled).toBe(true);
    finish(false);
    await settle();
    expect((tryAgain(view) as HTMLButtonElement).disabled).toBe(false);
  });
});
