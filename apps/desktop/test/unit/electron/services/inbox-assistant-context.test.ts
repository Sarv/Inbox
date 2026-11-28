import { describe, expect, it, vi } from 'vitest';

import { fallbackInboxAssistantSearchPlan, planInboxAssistantSearch } from '../../../../electron/services/inbox-assistant-answer';
import { buildInboxAgentChatHistory, buildInboxAssistantContext, INBOX_AGENT_HISTORY_MAX_CHARS } from '../../../../electron/services/inbox-assistant-context';
import type { InboxAssistantExchange, InboxAssistantRequest, InboxAssistantSource } from '../../../../src/types/inbox-assistant';

const request = (overrides: Partial<InboxAssistantRequest> = {}): InboxAssistantRequest => ({
  requestId: 'next', chatId: 'chat-main', question: 'How long was it valid?', accountIds: ['primary', 'secondary'], previousExchangeId: 'second', ...overrides,
});
const source = (overrides: Partial<InboxAssistantSource> = {}): InboxAssistantSource => ({
  id: 'S1', kind: 'message', accountId: 'primary', accountEmail: 'sales@sarv.example', emailId: 'tcs-quote',
  subject: 'TCS quotation Q-104 revision 2', from: 'sales@sarv.example', to: ['buyer@tcs.example'],
  date: 1_791_600_000, folder: 'Sent', sent: true, excerpt: 'PRIVATE FULL SOURCE EXCERPT MUST BE RE-READ', ...overrides,
});
const exchange = (overrides: Partial<InboxAssistantExchange> = {}): InboxAssistantExchange => ({
  id: 'first', question: 'What quote did I send to TCS?', accountIds: ['primary', 'secondary'], createdAt: 1_000,
  answer: { text: 'The TCS quote had two revisions.', sources: [source()], coverage: [], warnings: [] }, ...overrides,
});
const history = () => [exchange(), exchange({ id: 'second', question: 'Which was the latest revision?', createdAt: 2_000,
  answer: { text: 'Revision 2 was the latest observed sent revision.', sources: [source({ accountId: 'secondary', accountEmail: 'rc@sarv.example', emailId: 'revision-2' })], coverage: [], warnings: [] } })];
const guidance = (id: string, question: string) => exchange({ id, question,
  answer: { text: 'App-owned guidance without email research.', sources: [], coverage: [], warnings: [] } });

describe('Inbox Agent persisted conversation context', () => {
  it.each([
    ['Hello', 'Find the latest quotation I sent'],
    ['Help', 'Find the latest invoice'],
    ['What can you do?', 'Show my latest meetings today'],
    ['Delete all promotional emails', 'Find the latest quotation I sent'],
    ['Send this email', 'Find the latest invoice'],
  ])('does not use %s as the research topic for %s', (priorQuestion, question) => {
    const saved = [guidance('guidance', priorQuestion)];
    expect(buildInboxAssistantContext(saved, request({ previousExchangeId: 'guidance', question })))
      .toEqual({ sourceRefs: [], contextualizedQuestion: question, isFollowUp: false });
  });

  it.each(['Help', 'Thanks!', 'Okay, thanks', 'Hello', 'Delete all promotional emails'])('resumes the preceding valid topic through %s', question => {
    const saved = [exchange({ id: 'quote' }), guidance('guidance', question)];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'guidance', question: 'How much?' }));
    expect(context.topicTerms).toEqual(['TCS']);
    expect(context.intent).toBe('sent');
    expect(context.sourceRefs).toEqual([{ accountId: 'primary', emailId: 'tcs-quote' }]);
    expect(JSON.parse(context.historyContext!).turns).toEqual([expect.objectContaining({ question: 'What quote did I send to TCS?' })]);
  });

  it('rebuilds a clean research anchor from restored greeting and guidance turns', () => {
    const saved = [guidance('hello', 'Hello'), exchange({ id: 'quote', question: 'Find the latest quotation I sent to TCS' }),
      guidance('help', 'What can you do?'), guidance('thanks', 'Thank you very much!')];
    const context = buildInboxAssistantContext(JSON.parse(JSON.stringify(saved)), request({ previousExchangeId: 'thanks', question: 'How much?' }));
    expect(context.topicTerms).toEqual(['TCS']);
    expect(context.historyContext).not.toContain('Hello');
    expect(context.historyContext).not.toContain('App-owned');
    expect(context.historyContext).not.toContain('What can you do?');
  });

  it('preserves research scope across guidance without exposing excluded-account answers', () => {
    const saved = [exchange({ id: 'quote' }), { ...guidance('help', 'Help'), accountIds: ['third'] }];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'help', accountIds: ['primary'], question: 'How much?' }));
    expect(context.topicTerms).toEqual(['TCS']);
    expect(context.historyContext).not.toContain('answerContextOnly');
    expect(context.sourceRefs).toEqual([{ accountId: 'primary', emailId: 'tcs-quote' }]);
  });

  it('keeps the customer context when a follow-up switches from my sent quote to a team member submission', () => {
    const context = buildInboxAssistantContext(history(), request({ question: 'This was sent by my team members, what did Prakash submit last?' }));
    expect(context.historyContext).toContain('TCS');
    expect(fallbackInboxAssistantSearchPlan(context.contextualizedQuestion).intent).toBe('all');
    expect(fallbackInboxAssistantSearchPlan('What quote did I send to my team?').intent).toBe('sent');
  });
  it('preserves a lowercase project anchor after a team correction instead of searching every proposal by that person', async () => {
    const saved = [exchange({ id: 'epfo', question: 'check aabout epfo final propsal we send',
      answer: { text: 'Only coordination was found.', sources: [source({ subject: 'EPFO demo coordination', emailId: 'epfo-coordination' })], coverage: [], warnings: [] } })];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'epfo', question: 'this is send by my team members so fis what prakash submit last' }));
    expect(context.topicTerms).toEqual(['epfo']);
    expect(context.participantTerms).toEqual(['prakash']);
    expect(context.sourceRefs).toEqual([{ accountId: 'primary', emailId: 'epfo-coordination' }]);
    const callAI = vi.fn().mockResolvedValue(JSON.stringify({ queries: ['Prakash', 'proposal'], entityTerms: ['Prakash'], intent: 'sent', quoteIntent: true, filters: {} }));
    const plan = await planInboxAssistantSearch(context.contextualizedQuestion, callAI, context);
    expect(plan.intent).toBe('all');
    expect(plan.topicTerms).toEqual(['epfo']);
    expect(plan.participantTerms).toEqual(['prakash']);
    expect(plan.queries[0]).toBe('epfo');
    expect(callAI.mock.calls[0][0]).toContain('check aabout epfo final propsal we send');
  });

  it.each(['What did Prakash submit?', 'What Prakash submit last?', 'What has Prakash shared?'])('keeps the project and broadens sender scope for %s', async question => {
    const saved = [exchange({ id: 'epfo', question: 'What proposal did we send for EPFO?' })];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'epfo', question }));
    expect(context.topicTerms).toEqual(['EPFO']);
    expect(context.participantTerms).toEqual(['Prakash']);
    const plan = await planInboxAssistantSearch(context.contextualizedQuestion, vi.fn().mockRejectedValue(new Error('offline')), context);
    expect(plan.intent).toBe('all');
    expect(plan.topicTerms).toEqual(['EPFO']);
    expect(plan.queries).toContain('EPFO');
  });

  it('retains the original project across restored team-member follow-ups and answer topic drift', () => {
    const saved = [exchange({ id: 'epfo', question: 'What proposal did we send for EPFO?' }),
      exchange({ id: 'team', question: 'What did Prakash submit last?', answer: { text: 'Unrelated tender answer.',
        sources: [source({ subject: 'Unrelated tender', emailId: 'unrelated' })], coverage: [], warnings: [] } })];
    const context = buildInboxAssistantContext(JSON.parse(JSON.stringify(saved)), request({ previousExchangeId: 'team', question: 'Read the actual proposal and tell me the amount' }));
    expect(context.topicTerms).toEqual(['EPFO']);
    expect(context.historyContext).toContain('What proposal did we send for EPFO?');
  });

  it('keeps a team sender correction for later vague turns and allows an explicit personal-Sent override', async () => {
    const saved = [exchange({ id: 'epfo', question: 'What proposal did we send for EPFO?' }),
      exchange({ id: 'team', question: 'What did Prakash submit last?' }),
      exchange({ id: 'document', question: 'Read the actual proposal' })];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'document', question: 'How much?' }));
    expect(context.topicTerms).toEqual(['EPFO']);
    expect(context.participantTerms).toEqual(['Prakash']);
    expect(context.intent).toBe('all');
    const model = vi.fn().mockResolvedValue(JSON.stringify({ queries: ['proposal'], entityTerms: [], intent: 'sent', quoteIntent: true, filters: {} }));
    expect((await planInboxAssistantSearch(context.contextualizedQuestion, model, context)).intent).toBe('all');
    const personal = buildInboxAssistantContext(saved, request({ previousExchangeId: 'document', question: 'Which of these did I personally send?' }));
    expect(personal.intent).toBe('sent');
    expect(personal.participantTerms).toBeUndefined();
  });
  it('reconstructs all relevant earlier turns for a third question after restoring persisted history', () => {
    const restored = JSON.parse(JSON.stringify(history())) as InboxAssistantExchange[];
    const context = buildInboxAssistantContext(restored, request());
    expect(context.isFollowUp).toBe(true);
    expect(context.historyContext).toContain('What quote did I send to TCS?');
    expect(context.historyContext).toContain('Which was the latest revision?');
    expect(context.contextualizedQuestion).toContain('How long was it valid?');
    expect(context.contextualizedQuestion).toContain('What quote did I send to TCS?');
    expect(context.sourceRefs).toEqual([
      { accountId: 'secondary', emailId: 'revision-2' }, { accountId: 'primary', emailId: 'tcs-quote' },
    ]);
    expect(context.historyContext).toContain('answerContextOnly');
    expect(context.historyContext).toContain('Re-read the scoped sources');
    expect(context.historyContext).not.toContain('PRIVATE FULL SOURCE EXCERPT');
  });

  it('retains sent quotation intent in deterministic planning when the AI provider is unavailable', async () => {
    const context = buildInboxAssistantContext(history(), request());
    const fallback = await planInboxAssistantSearch(context.contextualizedQuestion, vi.fn().mockRejectedValue(new Error('offline')), { historyContext: context.historyContext });
    expect(fallback.intent).toBe('sent');
    expect(fallback.quoteIntent).toBe(true);
    expect(fallback.entityTerms).toContain('TCS');
  });

  it('allows the latest question to explicitly include received mail instead of inheriting Sent only', () => {
    const context = buildInboxAssistantContext(history(), request({ question: 'What changed in the received revision?' }));
    expect(context.isFollowUp).toBe(true);
    expect(fallbackInboxAssistantSearchPlan(context.contextualizedQuestion).intent).toBe('all');
  });

  it('never includes later turns after the referenced previous exchange', () => {
    const context = buildInboxAssistantContext([...history(), exchange({ id: 'future', question: 'What quote did I send to SECRET-FUTURE?' })], request());
    expect(context.historyContext).not.toContain('SECRET-FUTURE');
  });

  it('retains user questions across scope changes without leaking excluded account answers or sources', () => {
    for (const accountIds of [['primary'], ['secondary'], ['primary', 'secondary', 'third']]) {
      const context = buildInboxAssistantContext(history(), request({ accountIds }));
      expect(context.isFollowUp).toBe(true);
      expect(context.historyContext).toContain('What quote did I send to TCS?');
      expect(context.historyContext).not.toContain('answerContextOnly');
      expect(context.historyContext).not.toContain('The TCS quote had two revisions.');
      expect(context.historyContext).not.toContain('Revision 2 was the latest observed sent revision.');
      expect(context.sourceRefs.every(ref => accountIds.includes(ref.accountId))).toBe(true);
      const excluded = ['primary', 'secondary'].filter(id => !accountIds.includes(id));
      const parsed = JSON.parse(context.historyContext!);
      expect(parsed.sourceMetadata.every((item: { account: string }) => !excluded.some(id => item.account === (id === 'primary' ? 'sales@sarv.example' : 'rc@sarv.example')))).toBe(true);
    }
  });

  it('matches account scope without depending on selection order', () => {
    expect(buildInboxAssistantContext(history(), request({ accountIds: ['secondary', 'primary'] })).sourceRefs).toHaveLength(2);
  });

  it('keeps older exact-scope topic turns across unrelated account-scope turns without their private context', () => {
    const scoped = [history()[0]!, exchange({ id: 'private', question: 'PRIVATE OTHER ACCOUNT QUESTION', accountIds: ['third'],
      answer: { text: 'PRIVATE OTHER ACCOUNT ANSWER', sources: [source({ accountId: 'third', emailId: 'private' })], coverage: [], warnings: [] } }), history()[1]!];
    const context = buildInboxAssistantContext(scoped, request());
    expect(context.historyContext).toContain('TCS');
    expect(context.historyContext).not.toContain('PRIVATE OTHER ACCOUNT');
    expect(context.sourceRefs.every(ref => ref.accountId !== 'third')).toBe(true);
  });

  it('also rejects an excluded-account source attached to an otherwise same-scope historical turn', () => {
    const saved = history();
    saved[1]!.answer.sources.push(source({ accountId: 'third', emailId: 'do-not-read', subject: 'SECRET THIRD ACCOUNT SUBJECT' }));
    const context = buildInboxAssistantContext(saved, request());
    expect(context.historyContext).not.toContain('SECRET THIRD');
    expect(context.sourceRefs).not.toContainEqual({ accountId: 'third', emailId: 'do-not-read' });
  });

  it('does not pin old quotes or add prior context to an unrelated new customer question', () => {
    for (const question of ['What quote did I send to Acme?', 'And what about the latest quote I sent to Acme?', 'What about the quote to IBM?', 'How much was the IBM quotation?', 'How much was the Acme quotation?', 'Show all unread mail']) {
      expect(buildInboxAssistantContext(history(), request({ question }))).toEqual({ sourceRefs: [], contextualizedQuestion: question, isFollowUp: false });
    }
  });

  it.each([
    'is any meetings invite today',
    'Show my latest meetings today',
    'What was my last login alert?',
    'Find the latest invoice',
    'Show me previous security alerts',
    'Show the latest invoices this week',
    'Show the latest invoices this  week',
    'Find the latest meeting invitations this morning',
    'Show me the latest newsletter',
  ])('does not inherit quotation scope for an independent content request: %s', question => {
    expect(buildInboxAssistantContext(history(), request({ question })))
      .toEqual({ sourceRefs: [], contextualizedQuestion: question, isFollowUp: false });
  });

  it.each(['Which was the latest revision?', 'What was the last one?', 'What about the same proposal?',
    'Find the latest quotation', 'What are their latest meeting invitations?', 'Find the invoice for this customer',
    'Read source S1 and find its invoice', 'Back to the TCS quote, find the invoice'])('preserves actual topic references for %s', question => {
    expect(buildInboxAssistantContext(history(), request({ question })).isFollowUp).toBe(true);
  });

  it('uses prior user subjects rather than irrelevant retrieved candidates to detect a new request', () => {
    const saved = [exchange({ id: 'quote', answer: { text: 'No verified details found.', sources: [source({ subject: 'Latest meeting invitation and invoice' })], coverage: [], warnings: [] } })];
    const question = 'Find the latest invoice';
    expect(buildInboxAssistantContext(saved, request({ previousExchangeId: 'quote', question })))
      .toEqual({ sourceRefs: [], contextualizedQuestion: question, isFollowUp: false });
  });

  it('recovers an independent subject boundary from restored history after a vague follow-up', () => {
    const saved = [exchange({ id: 'quote' }), exchange({ id: 'amount', question: 'How much?' }),
      exchange({ id: 'invoice', question: 'Find the latest invoice', answer: { text: 'Invoice found.',
        sources: [source({ emailId: 'invoice', subject: 'Invoice 42', sent: false })], coverage: [], warnings: [] } })];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'invoice', question: 'How much?' }));
    expect(context.historyContext).toContain('Find the latest invoice');
    expect(context.historyContext).not.toContain('TCS');
    expect(context.intent).toBeUndefined();
    expect(context.sourceRefs).toEqual([{ accountId: 'primary', emailId: 'invoice' }]);
  });

  it.each(['How much?', 'Amount?', 'Tell me more', 'Who received it?'])('retains genuine short follow-up context for %s', question => {
    expect(buildInboxAssistantContext(history(), request({ question })).isFollowUp).toBe(true);
  });

  it('can return to an earlier named quotation after an unrelated customer turn', () => {
    const saved = [...history(), exchange({ id: 'acme', question: 'What quote did I send to Acme?',
      answer: { text: 'Acme quotation.', sources: [source({ subject: 'Acme quotation', emailId: 'acme-quote', to: ['buyer@acme.example'] })], coverage: [], warnings: [] } })];
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'acme', question: 'Back to the TCS quote, how long was it valid?' }));
    expect(context.sourceRefs).toContainEqual({ accountId: 'primary', emailId: 'tcs-quote' });
    expect(context.sourceRefs).not.toContainEqual({ accountId: 'primary', emailId: 'acme-quote' });
    expect(context.historyContext).not.toContain('Acme');
  });

  it('bounds JSON context and source references while retaining every relevant prior question', () => {
    const saved = Array.from({ length: 20 }, (_, index) => exchange({
      id: `turn-${index}`, question: index === 0 ? 'What quote did I send to TCS?' : `What changed in revision stage-${index}? ${'Extra question detail '.repeat(300)}`,
      answer: { text: 'Long prior answer '.repeat(500), sources: Array.from({ length: 8 }, (_, number) => source({
        emailId: `message-${index}-${number}`, subject: 'TCS subject '.repeat(100), filename: 'quotation.pdf',
      })), coverage: [], warnings: [] },
    }));
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'turn-19' }));
    expect(context.historyContext!.length).toBeLessThanOrEqual(6_000);
    const parsed = JSON.parse(context.historyContext!);
    expect(parsed.turns).toHaveLength(20);
    expect(parsed.turns[0].question).toContain('TCS');
    expect(parsed.turns.at(-1).question).toContain('stage-19');
    expect(context.sourceRefs).toHaveLength(12);
  });

  it('returns clean no-context results for a new conversation or unknown prior exchange', () => {
    expect(buildInboxAssistantContext(history(), request({ previousExchangeId: undefined })).isFollowUp).toBe(false);
    expect(buildInboxAssistantContext(history(), request({ previousExchangeId: 'missing' })).historyContext).toBeUndefined();
  });

  it('never treats a different named chat as conversation context', () => {
    const other = history().map(item => ({ ...item, chatId: 'other-chat' }));
    expect(buildInboxAssistantContext(other, request()).historyContext).toBeUndefined();
    expect(buildInboxAssistantContext(other, request()).sourceRefs).toEqual([]);
  });

  it('windows long persisted conversations around the original topic and newest follow-ups without changing history', () => {
    const saved = Array.from({ length: 60 }, (_, index) => exchange({ id: `long-${index}`,
      question: index === 0 ? 'What quote did I send to TCS?' : `What changed in revision ${index}?` }));
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'long-59' }));
    const parsed = JSON.parse(context.historyContext!);
    expect(parsed.turns).toHaveLength(20);
    expect(parsed.turns[0].question).toContain('TCS');
    expect(parsed.turns.at(-1).question).toContain('revision 59');
    expect(parsed.omittedMiddleTurns).toBe(40);
    expect(context.historyContext!.length).toBeLessThanOrEqual(6_000);
    expect(saved).toHaveLength(60);
  });

  it('retains a sender correction from the middle of a long conversation outside the prompt window', () => {
    const saved = Array.from({ length: 60 }, (_, index) => exchange({ id: `long-${index}`,
      question: index === 0 ? 'What proposal did we send for EPFO?' : index === 1 ? 'What did Prakash submit last?' : `What changed in revision ${index}?` }));
    const context = buildInboxAssistantContext(saved, request({ previousExchangeId: 'long-59', question: 'How much?' }));
    expect(context.intent).toBe('all');
    expect(context.participantTerms).toEqual(['Prakash']);
    expect(context.topicTerms).toEqual(['EPFO']);
    expect(JSON.parse(context.historyContext!).turns).toHaveLength(20);
  });
});

describe('the conversation the agent is told about', () => {
  const tapas = exchange({ id: 'tapas', question: 'what is mobile number of tapas',
    answer: { text: 'I found Tapas Burman Swain in the address book, but no phone number was included. Would you like me to check their emails for a mobile number?', sources: [], coverage: [], warnings: [] } });
  const turns = (json: string | undefined) => (JSON.parse(json!) as { turns: Array<{ question: string; answer?: string; otherAccounts?: true }> }).turns;

  // Breaks: a reply that names no one ("find from email signature", "yes")
  // reaches the agent without the conversation, so it answers about whoever
  // it happens to find (the reported Tapas chat answered with someone else's
  // signature).
  it.each(['find from email signature', 'yes', 'the second one', 'find it from his email signature', 'Find the latest invoice'])
  ('carries the earlier question and answer with %j', question => {
    const json = buildInboxAgentChatHistory([tapas], request({ question, previousExchangeId: 'tapas' }));
    expect(turns(json)).toEqual([{ question: 'what is mobile number of tapas', answer: expect.stringContaining('Tapas Burman Swain') }]);
    expect(JSON.parse(json!).note).toMatch(/context only, not evidence/);
  });

  // Breaks: a first question, or one in a new chat, is sent another chat's
  // conversation.
  it('is absent when nothing came before in this chat', () => {
    expect(buildInboxAgentChatHistory([], request({ previousExchangeId: undefined }))).toBeUndefined();
    expect(buildInboxAgentChatHistory([{ ...tapas, chatId: 'other-chat' }], request({ previousExchangeId: undefined }))).toBeUndefined();
  });

  // Breaks: after a rewind, the turns the user took back are still sent.
  it('stops at the exchange the question follows', () => {
    const saved = [tapas, exchange({ id: 'later', question: 'later question' })];
    expect(turns(buildInboxAgentChatHistory(saved, request({ previousExchangeId: 'tapas' }))).map(turn => turn.question)).toEqual(['what is mobile number of tapas']);
    expect(turns(buildInboxAgentChatHistory(saved, request({ previousExchangeId: undefined }))).map(turn => turn.question)).toEqual(['what is mobile number of tapas', 'later question']);
  });

  // Breaks: an answer that rests on an account the user has since deselected
  // is sent to the provider with a question about the other accounts.
  it('sends only the question of a turn with a different account selection', () => {
    expect(turns(buildInboxAgentChatHistory([exchange({ id: 'one', accountIds: ['primary'] })], request({ previousExchangeId: 'one' }))))
      .toEqual([{ question: 'What quote did I send to TCS?', otherAccounts: true }]);
    expect(turns(buildInboxAgentChatHistory([exchange({ id: 'one' })], request({ previousExchangeId: 'one' }))))
      .toEqual([{ question: 'What quote did I send to TCS?', answer: 'The TCS quote had two revisions.' }]);
  });

  // Breaks: a long chat sends an unbounded prompt (cost, provider limits), or
  // the bound cuts the newest turns instead of the oldest.
  it('keeps the newest turns in full and stays within its size', () => {
    const long = 'x'.repeat(5_000);
    const saved = Array.from({ length: 30 }, (_, index) => exchange({ id: `t${index}`, question: `question ${index} ${long}`,
      answer: { text: `answer ${index} ${long}`, sources: [], coverage: [], warnings: [] } }));
    const json = buildInboxAgentChatHistory(saved, request({ previousExchangeId: 't29' }))!;
    expect(json.length).toBeLessThanOrEqual(INBOX_AGENT_HISTORY_MAX_CHARS);
    const context = JSON.parse(json) as { turns: Array<{ question: string; answer?: string }>; omittedEarlierTurns: number };
    expect(context.turns.at(-1)!.question).toMatch(/^question 29 /);
    expect(context.turns.at(-1)!.answer!.length).toBe(1_500);
    expect(context.omittedEarlierTurns + context.turns.length).toBe(30);
  });

  // Breaks: a model's hidden reasoning saved in an answer is sent back to it.
  it('drops reasoning blocks from earlier answers', () => {
    const json = buildInboxAgentChatHistory([exchange({ id: 'one', answer: { text: '<think>secret plan</think>Visible answer', sources: [], coverage: [], warnings: [] } })], request({ previousExchangeId: 'one' }));
    expect(turns(json)[0]!.answer).toBe('Visible answer');
  });
});
