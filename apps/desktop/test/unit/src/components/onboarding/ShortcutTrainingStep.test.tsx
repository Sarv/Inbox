// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ShortcutTrainingStep } from '../../../../../src/components/onboarding/ShortcutTrainingStep';
import { cleanup, render } from '../../../../helpers/render';

vi.mock('../../../../../src/store/email-store', () => ({ useEmailStore: (select: (s: object) => unknown) => select({ syncing: false, syncStatus: null }) }));
afterEach(() => { cleanup(); localStorage.clear(); });

describe('ShortcutTrainingStep', () => {
  // Breaks: a new user learns that r answers one person, and their first answer
  // with it goes to everybody on the mail, or the other way round.
  it.each([
    [undefined, 'Reply to the sender'], ['reply', 'Reply to the sender'], ['replyAll', 'Reply to all'],
  ])('teaches r as what the key does with the choice %s: %s', (choice, text) => {
    localStorage.setItem('sarvinbox-settings', JSON.stringify({ defaultReplyBehavior: choice }));
    const view = render(<ShortcutTrainingStep onNext={vi.fn()} />);
    const taught = view.all('kbd, span, div').map((el) => el.textContent).filter((t) => t?.startsWith('rReply'));
    expect(taught).toContain(`r${text}`);
    // The other keys keep their text.
    expect(view.container.textContent).toContain('Archive');
  });
});
