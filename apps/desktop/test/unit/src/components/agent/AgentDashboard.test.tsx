// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentDashboard } from '../../../../../src/components/agent/AgentDashboard';
import { useEmailStore } from '../../../../../src/store/email-store';
import { cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

// The agent overview now shares the AI Settings dashboard with processing
// progress. Moving it must preserve review, drafts, learning and navigation.
const ok = <T,>(data: T) => Promise.resolve({ success: true, data });
const draft = {
  id: 'draft-decision', emailId: 'draft-email', threadId: 'draft-thread',
  senderAddress: 'draft@example.com', proposedAction: 'reply', confidence: 0.9,
  reasoning: 'Reply needed', status: 'auto', userFeedback: null,
  proposedAt: 1000, resolvedAt: 1001, draftBody: 'Saved draft reply',
  subject: 'Saved draft subject', fromName: 'Draft Sender',
};
const proposal = {
  ...draft, id: 'proposal', emailId: 'proposal-email', status: 'pending',
  subject: 'Review subject', fromName: 'Review Sender', fromAddress: 'review@example.com',
};
const action = {
  id: 'action', emailId: 'action-email', actionType: 'archive', source: 'agent_auto',
  actionValue: null, senderAddress: 'activity@example.com', timestamp: 1002,
  subject: 'Activity subject', fromName: 'Activity Sender',
};
const offDraft = vi.fn();
const offPipeline = vi.fn();
const api = {
  agent: {
    getProposals: vi.fn(() => ok([proposal])),
    resolveProposal: vi.fn(() => ok({})),
    getWaitingDrafts: vi.fn(() => ok({ total: 31, drafts: [draft] })),
    getAccuracyMetrics: vi.fn(() => ok({ total: 4, approved: 3, rejected: 1, accuracy: 0.75 })),
    getAgentActions: vi.fn(() => ok([action])),
    undoAction: vi.fn(() => ok({ undone: 'archive', emailId: action.emailId })),
    getActionStats: vi.fn(() => ok({ totalActions: 12, actionCounts: {}, topSenders: [{ email: 'vip@example.com', actionCount: 5 }], avgActionsPerDay: 3, mostActiveHour: 9 })),
    getSenderTiers: vi.fn(() => ok({ vip: ['vip@example.com'], noise: [], regular: [] })),
    getPeakHours: vi.fn(() => ok([9, 10])),
    getContactTypeCounts: vi.fn(() => ok({ colleague: 2 })),
    getLearningSummary: vi.fn(() => ok({ totalActions: 12, fromHistory: 8, fromLive: 4, uniqueSenders: 3 })),
    getPipelineStats: vi.fn(() => ok({ totalEmails: 900, agentPending: 12, agentDone: 777 })),
    getCategoryReadiness: vi.fn(() => ok([{ slug: 'finance', name: 'Finance', totalActions: 6, dominantAction: 'archive', rate: 1, ready: true }])),
    getAiActionCounts: vi.fn(() => ok({ byKind: {}, emails: 0, categorized: 0 })),
    onDraftReady: vi.fn(() => offDraft),
    onPipelineStats: vi.fn(() => offPipeline),
  },
};

function button(view: Mounted, text: string): HTMLElement {
  const found = view.all('button').find(row => row.textContent?.trim() === text);
  if (!found) throw new Error(`Missing button: ${text}`);
  return found;
}

const statCard = (view: Mounted, label: string) => view.all('div.rounded-xl').find(card => card.textContent?.startsWith(label))?.textContent;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: true, autoRead: true }));
  localStorage.setItem('sarvinbox-agent-config-version', '3'); // the user's own choice, made after the one-time reset
  api.agent.getProposals.mockImplementation(() => ok([proposal]));
  api.agent.getWaitingDrafts.mockImplementation(() => ok({ total: 31, drafts: [draft] }));
  api.agent.getAgentActions.mockImplementation(() => ok([action]));
  api.agent.getLearningSummary.mockImplementation(() => ok({ totalActions: 12, fromHistory: 8, fromLive: 4, uniqueSenders: 3 }));
  api.agent.getPipelineStats.mockImplementation(() => ok({ totalEmails: 900, agentPending: 12, agentDone: 777 }));
  vi.stubGlobal('window', Object.assign(globalThis.window, { electronAPI: api }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('embedded Email Agent overview', () => {
  // Breaks: a user who never opened the settings is told the agent is off while it sorts their mail.
  it.each([
    [null, 'Suggest only'],
    [{ enabled: false, autoRead: true }, 'Off'],
    [{ enabled: true, autoTriage: true }, 'Active'],
  ])('says what the agent may do with settings %j: %s', async (stored, label) => {
    localStorage.removeItem('sarvinbox-agent-config');
    if (stored) localStorage.setItem('sarvinbox-agent-config', JSON.stringify(stored));
    const view = render(<AgentDashboard />);
    await settle();
    expect(view.container.textContent).toContain(`Email Agent${label}`);
  });

  it('retains unique metrics, reviews, drafts, activity and learning under a section heading', async () => {
    const view = render(<AgentDashboard />);
    await settle();
    const heading = view.find('#email-agent-overview-heading');
    expect(heading?.tagName).toBe('H2');
    expect(heading?.textContent).toBe('Email Agent');
    expect(view.find('section[aria-labelledby="email-agent-overview-heading"]')).not.toBeNull();
    expect(view.find('h1')).toBeNull();
    for (const content of ['Active', 'Learned from 12 actions across 3 senders', 'Downloaded emails gone through', '777', '12 eligible pending across all dates', 'Actions taken', 'Drafts ready', 'Disagreement rate', '25%', 'Needs your review', 'Review subject', 'Saved draft subject', 'Activity subject', 'Automation readiness', 'Most interaction', 'Sender tiers', 'Contacts by type']) {
      expect(view.container.textContent).toContain(content);
    }
  });

  // Breaks: "Your active hours" shows only its axis: a bar's height is a percentage, which
  // is nothing in a column that has no height of its own.
  it('gives every hour a column as high as the chart, tallest for the busiest', async () => {
    const view = render(<AgentDashboard />);
    await settle();
    const bars = view.all('div').filter(element => element.style.height.endsWith('%') && element.parentElement?.parentElement?.className.includes('items-end'));
    expect(bars).toHaveLength(24);
    for (const bar of bars) expect(bar.parentElement!.className.split(' ')).toContain('h-full');
    expect([bars[9]!.style.height, bars[10]!.style.height, bars[11]!.style.height]).toEqual(['100%', '86%', '18%']);
  });

  // Breaks: a reply that may have reached somebody is listed as a draft that still waits,
  // the user answers again, and the other side has both.
  it('tells a drafted, a sent and a maybe sent reply apart', async () => {
    api.agent.getAgentActions.mockImplementation(() => ok([null, 'auto-sent', 'auto-maybe-sent'].map((actionValue, index) => (
      { ...action, id: `r${index}`, actionType: 'reply', actionValue, fromName: `Person ${index}` } as never))));
    const view = render(<AgentDashboard />);
    await settle();
    const labels = view.all('span.font-medium').map((element) => element.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Saved draft reply', 'Drafted & sent reply', 'Drafted reply, may have been sent']));
  });

  // Breaks: "Learned from 1 actions across 1 senders".
  it('counts one action and one sender as one', async () => {
    api.agent.getLearningSummary.mockImplementation(() => ok({ totalActions: 1, fromHistory: 0, fromLive: 1, uniqueSenders: 1 }));
    const view = render(<AgentDashboard />);
    await settle();
    expect(view.container.textContent).toContain('Learned from 1 action across 1 sender');
    expect(view.container.textContent).not.toMatch(/1 actions|1 senders/);
  });

  it('opens proposal, draft, activity and contacts through the supplied navigation callbacks', async () => {
    const onNavigateToEmail = vi.fn();
    const onNavigateToContacts = vi.fn();
    const view = render(<AgentDashboard onNavigateToEmail={onNavigateToEmail} onNavigateToContacts={onNavigateToContacts} />);
    await settle();
    fire(button(view, 'Open draft'), 'click');
    fire(view.all('button').find(row => row.textContent?.includes('Saved draft subject'))!, 'click');
    fire(view.all('div').find(row => row.textContent === 'Activity subject')!, 'click');
    fire(button(view, 'Browse and edit in Contacts'), 'click');
    expect(onNavigateToEmail.mock.calls).toEqual([['proposal-email'], ['draft-email'], ['action-email']]);
    expect(onNavigateToContacts).toHaveBeenCalledOnce();
  });

  it('dismisses proposals and refreshes both agent data and the parent dashboard', async () => {
    const onRefresh = vi.fn();
    const view = render(<AgentDashboard onRefresh={onRefresh} />);
    await settle();
    fire(view.byLabel('Dismiss proposal from Review Sender'), 'click');
    await settle();
    expect(api.agent.resolveProposal).toHaveBeenCalledWith('proposal', false, 'dismissed');
    expect(view.container.textContent).not.toContain('Review subject');
    fire(view.byLabel('Refresh email agent'), 'click');
    await settle();
    expect(api.agent.getProposals).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenCalledOnce();
    view.unmount();
    expect(offDraft).toHaveBeenCalledOnce();
    expect(offPipeline).toHaveBeenCalledOnce();
  });

  // Breaks: an Undo that did not happen looks like one that did nothing at all, and the
  // user leaves the mail where the AI put it, thinking it is back.
  it('says when an action could not be undone, and marks it undone only when it was', async () => {
    const refusal = 'This cannot be undone yet. Try again once the account has synced.';
    api.agent.undoAction.mockResolvedValueOnce({ success: false, error: refusal } as never).mockRejectedValueOnce(new Error('no answer'));
    const view = render(<AgentDashboard />);
    await settle();
    for (const said of [refusal, 'Could not undo that action.']) {
      fire(button(view, 'Undo'), 'click');
      await settle();
      expect(view.find('[role="alert"]')?.textContent).toBe(said);
      expect(view.container.textContent).not.toContain('Undone');
    }
    const counted = api.agent.getAiActionCounts.mock.calls.length;
    api.agent.getAgentActions.mockImplementation(() => ok([{ ...action, undone: true }]));
    fire(button(view, 'Undo'), 'click');
    await settle();
    expect(view.find('[role="alert"]')).toBeNull();
    expect(view.container.textContent).toContain('Undone');
    // Breaks: "What the AI did" and "Actions taken" go on counting the action just undone.
    expect(api.agent.getAiActionCounts.mock.calls.length).toBeGreaterThan(counted);
    expect(statCard(view, 'Actions taken')).toContain('0auto');
  });

  // Breaks: an action undone on an earlier visit offers Undo again.
  it('still knows on the next visit that an action was undone', async () => {
    api.agent.getAgentActions.mockImplementation(() => ok([{ ...action, undone: true }]));
    const view = render(<AgentDashboard />);
    await settle();
    expect(view.container.textContent).toContain('Undone');
    expect(view.all('button').some(row => row.textContent === 'Undo')).toBe(false);
  });

  // Breaks: 31 replies wait in Drafts and the page says 8.
  it('says how many drafts wait, not how many it lists', async () => {
    const view = render(<AgentDashboard />);
    await settle();
    expect(statCard(view, 'Drafts ready')).toContain('31');
    expect(view.container.textContent).toContain('The newest 1 are shown; all 31 are in your Drafts folder.');
  });

  // Breaks: after a switch of account the page shows, and opens, the mail of the one before,
  // also when that one answers last.
  it('loads again for another account and drops the late answer of the one before', async () => {
    useEmailStore.setState({ activeAccountId: 'acct-a' });
    let answerLate: (value: unknown) => void = () => {};
    api.agent.getAgentActions.mockImplementationOnce(() => new Promise(resolve => { answerLate = resolve; }) as never);
    const view = render(<AgentDashboard />);
    api.agent.getAgentActions.mockImplementation(() => ok([{ ...action, subject: 'Mail of the other account' }]));
    act(() => useEmailStore.setState({ activeAccountId: 'acct-b' }));
    await settle();
    answerLate({ success: true, data: [action] });
    await settle();
    expect(view.container.textContent).toContain('Mail of the other account');
    expect(view.container.textContent).not.toContain('Activity subject');
  });

  it('keeps the setup information and agent settings path when learning has not started', async () => {
    localStorage.setItem('sarvinbox-agent-config', JSON.stringify({ enabled: false }));
    api.agent.getProposals.mockImplementation(() => ok([]));
    api.agent.getWaitingDrafts.mockImplementation(() => ok({ total: 0, drafts: [] }));
    api.agent.getAgentActions.mockImplementation(() => ok([]));
    api.agent.getLearningSummary.mockImplementation(() => ok({ totalActions: 0, fromHistory: 0, fromLive: 0, uniqueSenders: 0 }));
    api.agent.getPipelineStats.mockImplementation(() => ok({ totalEmails: 0, agentPending: 0, agentDone: 0 }));
    const view = render(<AgentDashboard />);
    await settle();
    for (const content of ['Your email agent is getting set up', 'Observes', 'Learns', 'Acts', 'AI → Email Agent']) {
      expect(view.container.textContent).toContain(content);
    }
  });
});
