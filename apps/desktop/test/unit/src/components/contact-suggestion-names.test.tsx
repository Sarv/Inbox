// @vitest-environment happy-dom
// Which name a suggested contact shows, and which one goes into the To header.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/components/Avatar', () => ({ Avatar: () => null }));
vi.mock('../../../../src/store/email-store', () => ({ useEmailStore: () => ({ folders: [] }) }));

import { AdvancedSearchPanel } from '../../../../src/components/AdvancedSearchPanel';
import { EmailInput } from '../../../../src/components/EmailInput';
import { act, cleanup, fire, render, settle, typeInto } from '../../../helpers/render';

const contact = (over: { name?: string | null; displayName?: string | null }) =>
  ({ id: 'c1', email: 'pat.doe@x.example', name: null, displayName: null, ...over });
const list = vi.fn();

/** Type into `input`, let the search timer run, and wait for the answer. */
const search = async (input: Element | null) => {
  fire(input, 'focusin');
  typeInto(input, 'pat');
  act(() => { vi.advanceTimersByTime(200); });
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers();
  window.electronAPI = { contacts: { list } } as unknown as typeof window.electronAPI;
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('EmailInput suggestions', () => {
  const pick = async (over: Parameters<typeof contact>[0]) => {
    list.mockResolvedValue({ success: true, data: { contacts: [contact(over)] } });
    const onChange = vi.fn();
    const view = render(<EmailInput value="" onChange={onChange} />);
    await search(view.find('input'));
    const shown = view.container.textContent;
    fire(view.find('input'), 'keydown', { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    return { shown, header: onChange.mock.calls[0]![0] as string };
  };

  // The recipient sees this name: the one the user chose, exactly as typed, not
  // the one some message gave.
  it('uses the name the user typed, as typed, over the one from mail', async () => {
    const { shown, header } = await pick({ name: 'American Express', displayName: 'pat de Souza' });
    expect(shown).toContain('pat de Souza');
    expect(shown).not.toContain('American Express');
    expect(header).toBe('pat de Souza <pat.doe@x.example>');
  });

  // Tidying a name from mail must not misspell one that is already right.
  it('capitalizes a name from mail written in one case and leaves mixed case alone', async () => {
    expect((await pick({ name: 'PAT mcdonald' })).header).toBe('Pat Mcdonald <pat.doe@x.example>');
    cleanup();
    expect((await pick({ name: 'Pat McDonald' })).header).toBe('Pat McDonald <pat.doe@x.example>');
  });

  // The field is split at commas that are not quoted: a bare "Doe, Pat" would become a
  // second, invalid recipient, and quotes or brackets in a name would break the address.
  // Changed on purpose (LT-064): the comma stays, in quotes, so she is not "Doe Pat".
  it('keeps the recipient whole whatever the name holds', async () => {
    expect((await pick({ displayName: 'Doe, "Pat" <x>' })).header).toBe('"Doe, Pat x" <pat.doe@x.example>');
  });

  // The user's own address has no name when they gave none: just the address.
  it('sends the bare address when the contact has no name', async () => {
    const { shown, header } = await pick({});
    expect(shown).toContain('Pat.doe');
    expect(header).toBe('pat.doe@x.example');
  });
});

describe('AdvancedSearchPanel suggestions', () => {
  // Breaks: a contact list that cannot be read closes the form, or writes what
  // was typed into app.log, which users attach to bug reports.
  it('stays usable when the contacts cannot be read, and logs no typed text', async () => {
    const written = vi.spyOn(console, 'error').mockImplementation(() => {});
    list.mockRejectedValue(new Error('no contact like pat'));
    const view = render(<AdvancedSearchPanel isOpen onClose={vi.fn()} onSearch={vi.fn()} />);
    await search(view.find('input[type="text"]'));
    expect((view.find('input[type="text"]') as HTMLInputElement).value).toBe('pat');
    const logged = JSON.stringify(written.mock.calls);
    expect(logged).toContain('could not load contact suggestions');
    expect(logged).not.toContain('pat');
    written.mockRestore();
  });

  // The search panel listed the mail name even after the user changed it.
  it('shows the name the user typed, else the one from mail, else only the address', async () => {
    const shown = async (over: Parameters<typeof contact>[0]) => {
      list.mockResolvedValue({ success: true, data: { contacts: [contact(over)] } });
      const view = render(<AdvancedSearchPanel isOpen onClose={vi.fn()} onSearch={vi.fn()} />);
      await search(view.find('input[type="text"]'));
      const row = view.all('button').find((button) => button.textContent?.includes('pat.doe@x.example'));
      cleanup();
      return row?.textContent;
    };
    expect(await shown({ name: 'American Express', displayName: 'Zed' })).toBe('ZZedpat.doe@x.example');
    expect(await shown({ name: 'Alice' })).toBe('AAlicepat.doe@x.example');
    expect(await shown({})).toBe('Ppat.doe@x.example');
  });
});
