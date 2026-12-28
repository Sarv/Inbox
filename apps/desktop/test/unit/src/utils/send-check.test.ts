import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ confirm: vi.fn(), reminder: vi.fn() }));
vi.mock('../../../../src/store/confirm-service', () => ({ requestConfirm: h.confirm }));
vi.mock('../../../../src/utils/attachment-reminder', () => ({ checkAttachmentBeforeSend: h.reminder }));

import { askBeforeSend, findSendProblem, type MessageToCheck } from '../../../../src/utils/send-check';

const field = (chips = '', typed = '') => ({ chips, typed });
const mail = (over: Partial<MessageToCheck> = {}): MessageToCheck =>
  ({ to: field('raj@example.com'), cc: field(), bcc: field(), text: 'Hello', html: '<p>Hello</p>', fileCount: 0, ...over });

describe('findSendProblem', () => {
  // A mail that has somebody to go to and something to say must never be held back.
  it('lets a complete message go, whichever field its people are in', () => {
    expect(findSendProblem(mail())).toBeNull();
    expect(findSendProblem(mail({ to: field(), cc: field('raj@example.com') }))).toBeNull();
    expect(findSendProblem(mail({ to: field(), bcc: field('', 'raj@example.com') }))).toBeNull();
    expect(findSendProblem(mail({ to: field('"J. Doe" <j@example.com>, "Doe, Ann" <ann@example.com>', 'Raj <raj@example.com>; kim@example.com') }))).toBeNull();
  });

  // `broken@` counted as a recipient: the box closed and the mail died in the Outbox.
  it.each([
    ['a wrong chip', { to: field('raj@example.com, broken@') }, 'broken@', 'to'],
    ['a wrong text still in the box', { cc: field('raj@example.com', 'priya@') }, 'priya@', 'cc'],
    ['a name nobody was chosen for', { bcc: field('', 'Priya') }, 'Priya', 'bcc'],
    ['the wrong one of two', { to: field('', 'raj@example.com, tom') }, 'tom', 'to'],
  ] as const)('names %s and its field', (_what, over, text, where) => {
    const problem = findSendProblem(mail(over as Partial<MessageToCheck>));
    expect(problem).toMatchObject({ field: where, wrong: true });
    expect(problem?.text).toContain(`\u201c${text}\u201d`);
  });

  // The key sent an empty reply the button refused.
  it('says what is missing', () => {
    expect(findSendProblem(mail({ to: field(' ') }))).toMatchObject({ text: 'Add a recipient first.', field: 'to', wrong: false });
    expect(findSendProblem(mail({ text: ' \n', html: '<p></p>' }))).toMatchObject({ text: 'Write something or attach a file first.', field: 'text', wrong: false });
  });

  // A file, a picture or a forwarded message is something to send.
  it('does not ask for words where there is something else to send', () => {
    const wordless = { text: '', html: '<p></p>' };
    expect(findSendProblem(mail({ ...wordless, fileCount: 1 }))).toBeNull();
    expect(findSendProblem(mail({ ...wordless, html: '<p><img src="https://x.example/a.png"></p>' }))).toBeNull();
    expect(findSendProblem(mail({ ...wordless, isForward: true }))).toBeNull();
  });
});

describe('askBeforeSend', () => {
  beforeEach(() => {
    h.confirm.mockResolvedValue(true);
    h.reminder.mockResolvedValue(true);
  });
  afterEach(() => vi.clearAllMocks());

  const questions = { subject: 'Plan', body: 'Hello', subjectIsOwn: true, attachments: [], exposesEncrypted: false };
  const MB = 1024 * 1024;

  // A question nobody needs makes people click every question away.
  it('asks nothing for an ordinary message, but still reminds of a forgotten file', async () => {
    expect(await askBeforeSend(questions)).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.reminder).toHaveBeenCalledWith({ subject: 'Plan', body: 'Hello', subjectIsOwn: true, attachmentCount: 0 });
    h.reminder.mockResolvedValue(false);
    expect(await askBeforeSend(questions)).toBe(false);
  });

  // Two files of 20 MB froze the window and were refused by the server in the end, without a word before.
  it('warns of a message above 25 MB, counted as it travels', async () => {
    expect(await askBeforeSend({ ...questions, attachments: [{ size: 18 * MB }] })).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
    h.confirm.mockResolvedValue(false);
    expect(await askBeforeSend({ ...questions, attachments: [{ size: 10 * MB }, { size: 11 * MB }] })).toBe(false);
    expect(h.confirm.mock.calls[0]![0].message).toContain('about 28 MB');
    expect(h.reminder).toHaveBeenCalledTimes(1);
  });

  // The text of an encrypted mail would leave in the clear because a sending address has no key.
  it('asks before quoting an encrypted message in a readable one', async () => {
    h.confirm.mockResolvedValue(false);
    expect(await askBeforeSend({ ...questions, exposesEncrypted: true })).toBe(false);
    expect(h.confirm.mock.calls[0]![0].title).toBe('Send without encryption?');
    h.confirm.mockResolvedValue(true);
    expect(await askBeforeSend({ ...questions, exposesEncrypted: true })).toBe(true);
  });
});
