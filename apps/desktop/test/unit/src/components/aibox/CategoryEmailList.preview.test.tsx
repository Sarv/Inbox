// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CategoryEmailList } from '../../../../../src/components/aibox/CategoryEmailList';
import { cleanup, render } from '../../../../helpers/render';
import { email, TEN_AM } from '../email-detail/email-fixture';

afterEach(cleanup);

describe('CategoryEmailList — the preview line', () => {
  const previewOf = (cleanBody: string): string => {
    const view = render(
      <CategoryEmailList
        emails={[email({ id: 'm', date: TEN_AM, cleanBody })]}
        loading={false}
        categoryName="Offers"
        onSelectEmail={vi.fn()}
        selectedEmailId={null}
      />,
    );
    return view.all('p').at(-1)!.textContent ?? '';
  };

  // Breaks: a category full of `<!DOCTYPE html>` rows, for senders who put their page in the text part too.
  it('shows words, never markup', () => {
    expect(previewOf('<!DOCTYPE html><html><body><p>Your order shipped</p></body></html>')).toBe('Your order shipped');
    expect(previewOf('Plain words')).toBe('Plain words');
  });

  // Breaks: a mail without a text shows an empty line that looks like a drawing fault.
  it('says so when there is nothing to preview', () => {
    expect(previewOf('')).toBe('(no content)');
  });
});

describe('CategoryEmailList — who a mail is from', () => {
  // Breaks: a mail without a sender has an empty line where every other list says "(no sender)".
  it.each([
    ['Priya Rao', 'priya@partner.test', 'Priya Rao'],
    ['', 'priya@partner.test', 'priya@partner.test'],
    ['', '', '(no sender)'],
  ])('names the sender (%s, %s)', (fromName, fromAddress, shown) => {
    const view = render(
      <CategoryEmailList emails={[email({ id: 'm', date: TEN_AM, fromName, fromAddress })]} loading={false} categoryName="Offers" onSelectEmail={vi.fn()} selectedEmailId={null} />,
    );
    expect(view.all('span')[0].textContent).toBe(shown);
  });
});
