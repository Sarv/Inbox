// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

import { AssistantDashboard } from '../../../../../src/components/assistant/AssistantDashboard';
import { CalendarDraftBanner } from '../../../../../src/components/assistant/CalendarDraftBanner';
import { MeetingDraftFields } from '../../../../../src/components/assistant/MeetingDraftFields';
import type { LocalCalendarAvailability, LocalCalendarAvailabilityRequest } from '../../../../../src/types/local-calendar';
import { cleanup, render, settle, toggle } from '../../../../helpers/render';

// What breaks if this file fails: the Inbox Agent calls the user's time zone
// "Asia/Calcutta", the name the system still gives it and nobody uses.

const START = Date.parse('2026-10-21T10:00Z');
const slot = { startMs: START, endMs: START + 1_800_000, label: 'Wed, 21 Oct 2026, 15:30' };
const proposal: LocalCalendarAvailability = { status: 'ready', startMs: START, endMs: START + 86_400_000, checkedAt: START, timeZone: 'Asia/Calcutta', durationMinutes: 30, calendarIds: ['local'], calendarNames: ['Personal'], scope: 'local-only', slots: [slot] };

afterEach(cleanup);

it('names the zone in the overview as people write it today', async () => {
  Object.assign(window, { electronAPI: { inboxAssistant: { dashboard: vi.fn(async () => ({ success: true, data: {
    generatedAt: START, accounts: [], counts: { unreadConversations: 0, uncategorizedUnreadConversations: 0, needsReplyConversations: 0 },
    needsReply: { total: 0, items: [], truncated: false }, followUps: { total: 0, items: [], truncated: false },
    meetings: { timeZone: 'Asia/Calcutta', scope: 'local-only', status: 'ready', items: [] }, warnings: [],
  } })) } } });
  const view = render(<AssistantDashboard accountIds={['a']} chats={[]} onChoosePrompt={vi.fn()} onOpenConversation={vi.fn()} onNewConversation={vi.fn()} />);
  await settle();
  expect(view.container.textContent).toContain('Local calendars only · Asia/Kolkata');
  expect(view.container.textContent).not.toContain('Calcutta');
});

it('names it so in the note above a meeting draft', () => {
  const view = render(<CalendarDraftBanner proposal={proposal} body={slot.label} />);
  expect(view.container.textContent).toContain('Local calendar checked · Asia/Kolkata');
});

it('names it so beside the meeting range, and still asks for the range in the same zone', async () => {
  Object.assign(window, { electronAPI: { calendar: { availability: vi.fn(), snapshot: vi.fn(async () => ({ success: true, data: { calendars: [], occurrences: [], preferences: {
    timeZone: 'Asia/Calcutta', workingDays: [1, 2, 3, 4, 5], workingStart: '10:00', workingEnd: '18:00', durationMinutes: 45, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, minimumNoticeMinutes: 0, slotIntervalMinutes: 15,
  } } })) } } });
  const onChange = vi.fn<(value: LocalCalendarAvailabilityRequest | undefined) => void>();
  const view = render(<MeetingDraftFields onChange={onChange} />);
  await settle();
  toggle(view.find('input[type="checkbox"]') as HTMLInputElement);
  await settle();
  expect(view.container.textContent).toContain('Asia/Kolkata · Saved working hours');
  expect(view.container.textContent).not.toContain('Calcutta');
  expect(onChange.mock.lastCall![0]!.timeZone).toBe('Asia/Calcutta');
});
