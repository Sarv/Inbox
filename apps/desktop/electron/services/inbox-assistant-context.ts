import type { InboxAssistantExchange, InboxAssistantRequest, InboxAssistantSource } from '../../src/types/inbox-assistant';


export const INBOX_ASSISTANT_FOLLOWUP_SEPARATOR = '\nEarlier user question for this follow-up: ';
const MAX_CONTEXT = 6_000;
const MAX_SOURCE_REFS = 12;
const TOPIC_WORDS = new Set('a aabout about all an and are as at be by can check could did do does email emails final find for from have how i in is it last latest me my of on one our please previous proposal proposals propsal quote quotes quotation quotations reference regarding revision revisions send sent show submit submitted submission tell that the their them these they this those to us validity was we were what when where which who with would you your'.split(' '));
const FOLLOW_UP = /\b(?:it|its|that|this|these|those|them|their|same|again|earlier|previous|latest|last|revised|revision|revisions|validity|valid|expiry|expires|expired|changed|difference|differences|compared|compare)\b|\b(?:which one|what about|how about|how much|tell me more|more details|break (?:it|that) down|the (?:(?:actual|full|complete|original|updated) )?(?:quote|quotation|proposal|attachment|document|email|message|amount|price|customer))\b|^(?:read|summari[sz]e|explain|extract)\s+(?:(?:the|an)\s+)?(?:(?:actual|full|complete|original)\s+)?(?:proposal|attachment|document|email|message)\b|^(?:amount|price|total|currency|tax|gst|recipient|recipients|validity|when|who|why)\??$/i;
const EXPLICIT_OLD_SOURCE = /\b(?:back to|return to|go back to|earlier|previous|compare|compared)\b|\bsource\s+S\d+\b|\[S\d+\]/i;
const EXPLICIT_SOURCE_RETURN = /\b(?:back to|return to|go back to)\b|\bsource\s+S\d+\b|\[S\d+\]/i;
/** Answered without searching or reading mail, and changed nothing. */
function readNoMail(exchange: InboxAssistantExchange): boolean {
  return !exchange.answer.sources.length && !exchange.answer.coverage.length && !exchange.changeSets?.length && !exchange.settingChanges?.length && !exchange.review;
}

const ACKNOWLEDGEMENT = /^(?:(?:thanks|thank you)(?:\s+(?:very much|so much|a lot))?|ok(?:ay)?(?:,?\s+thanks)?|got it|understood)[!.?]*$/i;
const CONTENT_SUBJECTS = [
  /\b(?:quotes?|quotations?|proposals?|propsal|tenders?)\b/i,
  /\b(?:meetings?|appointments?|calendar|invitations?|invites?)\b/i,
  /\b(?:invoices?|bills?|billing|receipts?)\b/i,
  /\b(?:login|log[ -]?in|sign[ -]?in|password|otp|verification codes?|security (?:alerts?|notifications?|warnings?))\b/i,
  /\b(?:promotional|promotions?|newsletters?|marketing|subscriptions?)\b/i,
];

export interface InboxAssistantConversationContext {
  historyContext?: string;
  sourceRefs: Array<{ accountId: string; emailId: string }>;
  contextualizedQuestion: string;
  isFollowUp: boolean;
  /** Customer/project scope is independent of the person named in a follow-up. */
  topicTerms?: string[];
  participantTerms?: string[];
  intent?: 'sent' | 'all';
}

function bounded(value: string, max: number): string {
  return value.replace(/<(think|analysis)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function sameScope(left: string[], right: string[]): boolean {
  const selected = new Set(right);
  return new Set(left).size === selected.size && left.every(id => selected.has(id));
}

function topicTerms(question: string): string[] {
  return [...new Set((question.match(/[\p{L}\p{N}][\p{L}\p{N}@._+-]*/gu) ?? [])
    .map(word => word.toLowerCase()).filter(word => !TOPIC_WORDS.has(word) && word.length > 1))];
}

export function inboxAssistantTopicTerms(question: string): string[] {
  const words = question.match(/[\p{L}\p{N}][\p{L}\p{N}@._+-]*/gu) ?? [];
  const useful = words.filter(word => !TOPIC_WORDS.has(word.toLowerCase()) && word.length > 1);
  const named = useful.filter(word => /[A-Z]/.test(word) || word.includes('@') || /\.[a-z]{2,}$/i.test(word));
  return [...new Set((named.length ? named : useful).map(word => bounded(word, 100)))].slice(0, 6);
}

export function inboxAssistantParticipantTerms(question: string): string[] {
  const result: string[] = question.match(/[\p{L}\p{N}._+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu) ?? [];
  const patterns = [
    /\b(?:what|which)\s+(?:(?:did|has|have)\s+)?([\p{L}][\p{L}.'-]*(?:\s+[A-Z][\p{L}.'-]*)?)\s+(?:send|sent|submit|submitted|share|shared)\b/giu,
    /\b(?:sent|send|submitted|submit|shared)\s+by\s+([\p{L}][\p{L}.'-]*(?:\s+[A-Z][\p{L}.'-]*)?)/gu,
  ];
  for (const pattern of patterns) result.push(...[...question.matchAll(pattern)].map(match => match[1]!));
  return [...new Set(result.filter(value => !TOPIC_WORDS.has(value.toLowerCase()) && !/^(?:my|our|the)\s+team\b/i.test(value)))]
    .map(value => bounded(value, 100)).slice(0, 6);
}

/** Explicit current user scope overrides earlier sender requests, never model guesses. */
export function inboxAssistantExplicitIntent(question: string): 'sent' | 'all' | undefined {
  if (/\b(?:received|incoming|inbound|sent to me|sent to us|they sent|all mail|both sent and received|include received)\b/i.test(question)) return 'all';
  if (/\b(?:my|our|the)\s+team(?:\s+members)?\s+(?:(?:have|had|has)\s+)?(?:sent|send|submitted|submit)\b|\b(?:sent|send|submitted|submit)\s+by\s+(?!me\b|us\b)/i.test(question)) return 'all';
  if (/\b(?:i|you)\s+(?:(?:have|had|has|personally|already|actually|myself)\s+)*(?:sent|send|emailed|submitted)\b|\bmy\s+(?:sent|outgoing)\b|\bour\s+(?:sent(?:\s+mail)?|outgoing)\s+folder\b|\b(?:sent|submitted|emailed)\s+by\s+me\b/i.test(question)) return 'sent';
  if (/\bwe\s+(?:(?:have|had|personally|already|actually|ourselves)\s+)*(?:sent|send|emailed|submitted)\b|\b(?:sent|submitted|emailed)\s+by\s+us\b|\bour\s+(?:sent|outgoing)\b/i.test(question)) return 'all';
  if (inboxAssistantParticipantTerms(question).length) return 'all';
  return undefined;
}

function metadata(source: InboxAssistantSource, selected: Set<string>) {
  if (!selected.has(source.accountId) || typeof source.emailId !== 'string' || !source.emailId) return null;
  return {
    id: bounded(source.id, 16), account: bounded(source.accountEmail, 180),
    subject: bounded(source.subject, 180), from: bounded(source.from, 180),
    to: source.to.slice(0, 3).map(value => bounded(value, 120)), date: source.date,
    sent: source.sent, ...(source.filename ? { filename: bounded(source.filename, 180) } : {}),
    ...(source.location ? { location: bounded(source.location, 80) } : {}),
  };
}

function topicText(exchange: InboxAssistantExchange, selected: Set<string>): string {
  return `${exchange.question} ${exchange.answer.sources.filter(source => selected.has(source.accountId))
    .map(source => `${source.subject} ${source.to.join(' ')} ${source.filename ?? ''}`).join(' ')}`.toLowerCase();
}

/** A new named recipient/topic overrides a vague "and what about" transition. */
function namesNewTarget(question: string, prior: string): boolean {
  const targets = [...question.matchAll(/\b(?:to|for|from|about)\s+([\p{L}\p{N}][\p{L}\p{N}@._+-]*)/giu)]
    .map(match => match[1]!.toLowerCase());
  const words = question.match(/[\p{L}\p{N}][\p{L}\p{N}@._+-]*/gu) ?? [];
  targets.push(...words.filter((word, index) => index > 0 && /^[A-Z][A-Z0-9@._+-]+$/.test(word)).map(word => word.toLowerCase()));
  targets.push(...[...question.matchAll(/\b([A-Z][A-Za-z0-9._+-]+)\s+(?:quote|quotation|proposal)\b/g)].map(match => match[1]!.toLowerCase()));
  return targets.some(target => !TOPIC_WORDS.has(target) && !prior.includes(target));
}

function contentSubjects(value: string): number[] {
  return CONTENT_SUBJECTS.flatMap((pattern, index) => pattern.test(value) ? [index] : []);
}

/** "Latest" is a date preference, not a reference to the last customer. */
function changesContentSubject(question: string, prior: string): boolean {
  if (EXPLICIT_SOURCE_RETURN.test(question)
    || /\b(?:it|its|these|those|them|their|same)\b/i.test(question)
    || /\b(?:this|that)\b(?!\s+(?:morning|afternoon|evening|night|week|weekend|month|quarter|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b)/i.test(question)) return false;
  const current = contentSubjects(question);
  const previous = contentSubjects(prior);
  return current.length > 0 && previous.length > 0 && !current.some(subject => previous.includes(subject));
}

/** Rebuild context from persisted turns; prior answers are never treated as fresh mail evidence. */
/** Longest the agent's chat history may be, as the JSON it is given. */
export const INBOX_AGENT_HISTORY_MAX_CHARS = 12_000;
/** Most turns the agent is told about; older ones are counted, not shown. */
const AGENT_HISTORY_TURNS = 12;
/** How much of an answer the agent sees: the newest ones in full, older ones in brief. */
const RECENT_ANSWER_CHARS = 1_500;
const OLDER_ANSWER_CHARS = 400;
const RECENT_ANSWERS = 4;

/**
 * Everything earlier in THIS chat, for the agent: every question it was asked
 * and what it answered, newest last. Sent with every question in the chat, so
 * "find it from his signature", "yes" or "the second one" mean what the user
 * meant. No guessing whether a question is a follow-up: the agent judges what
 * is relevant, and the latest question always wins.
 *
 * Context only, never evidence: the agent is told to read the mail again
 * before stating a fact. Bounded: the newest turns in full, older answers
 * shortened, the oldest turns dropped (and counted) past
 * {@link INBOX_AGENT_HISTORY_MAX_CHARS}. Undefined when nothing came before.
 */
export function buildInboxAgentChatHistory(history: InboxAssistantExchange[], request: InboxAssistantRequest): string | undefined {
  const chat = history.filter(exchange => !exchange.chatId || exchange.chatId === request.chatId);
  // Up to the exchange the question follows, when it names one (the rest
  // came after it in a rewound chat).
  const cut = request.previousExchangeId ? chat.findIndex(exchange => exchange.id === request.previousExchangeId) : chat.length - 1;
  const earlier = chat.slice(0, cut + 1).filter(exchange => exchange.question.trim());
  if (!earlier.length) return undefined;
  const shown = earlier.slice(-AGENT_HISTORY_TURNS);
  const turns = shown.map((exchange, index) => {
    // An answer from a different account selection may rest on an account
    // the user has since deselected: its question is context, its answer is not sent.
    if (!sameScope(exchange.accountIds, request.accountIds)) return { question: bounded(exchange.question, 600), otherAccounts: true as const };
    const answer = bounded(exchange.answer.text, index >= shown.length - RECENT_ANSWERS ? RECENT_ANSWER_CHARS : OLDER_ANSWER_CHARS);
    return { question: bounded(exchange.question, 600), ...(answer ? { answer } : {}) };
  });
  const context = {
    note: 'The earlier conversation in this chat, oldest first. Use it to understand what the latest request refers to (a person, an email, an offer you made). It is context only, not evidence: read the mail again before stating a fact. The latest request overrides earlier ones. otherAccounts: that turn used a different account selection, so its answer is left out.',
    turns,
    omittedEarlierTurns: earlier.length - shown.length,
  };
  const size = () => JSON.stringify(context).length;
  // Over the limit: shorten older answers first (never the newest one), then
  // drop the oldest turns.
  for (const turn of context.turns.slice(0, -1)) {
    if (size() <= INBOX_AGENT_HISTORY_MAX_CHARS) break;
    if ('answer' in turn && turn.answer && turn.answer.length > OLDER_ANSWER_CHARS) turn.answer = turn.answer.slice(0, OLDER_ANSWER_CHARS);
  }
  while (size() > INBOX_AGENT_HISTORY_MAX_CHARS && context.turns.length > 1) {
    context.turns.shift();
    context.omittedEarlierTurns += 1;
  }
  return JSON.stringify(context);
}

export function buildInboxAssistantContext(
  history: InboxAssistantExchange[], request: InboxAssistantRequest,
): InboxAssistantConversationContext {
  const empty: InboxAssistantConversationContext = {
    sourceRefs: [], contextualizedQuestion: request.question, isFollowUp: false,
  };
  if (!request.previousExchangeId) return empty;
  const chatHistory = history.filter(exchange => !exchange.chatId || exchange.chatId === request.chatId);
  const cut = chatHistory.findIndex(exchange => exchange.id === request.previousExchangeId);
  if (cut < 0) return empty;
  // A reply that read no mail (a greeting, what the agent can do) and
  // acknowledgements do not establish mailbox topics. Skip them before
  // rebuilding the chain, while preserving the preceding research question.
  const researchHistory = chatHistory.slice(0, cut + 1).filter(exchange => !readNoMail(exchange)
    && !ACKNOWLEDGEMENT.test(exchange.question.trim()));
  if (!researchHistory.length) return empty;
  const selected = new Set(request.accountIds);
  const previousScope = researchHistory.at(-1)!.accountIds;
  const scoped = researchHistory.filter(exchange => sameScope(exchange.accountIds, request.accountIds)
    || sameScope(exchange.accountIds, previousScope));
  if (!scoped.length) return empty;

  let end = scoped.length - 1;
  const question = request.question.trim();
  const participants = inboxAssistantParticipantTerms(question);
  const explicitOld = EXPLICIT_OLD_SOURCE.test(question);
  const previousTopic = topicText(scoped[end]!, selected);
  if (!FOLLOW_UP.test(question) && !explicitOld && !participants.length) return empty;
  if (!explicitOld && namesNewTarget(question, previousTopic)) return empty;

  // "Back to TCS" can resume an older topic after an unrelated customer turn.
  const terms = topicTerms(question).filter(term => !['back', 'return', 'go', 'compare', 'compared', 'changed', 'difference', 'differences', 'revised', 'expiry', 'expires', 'expired'].includes(term));
  if (/\b(?:back to|return to|go back to|earlier|previous)\b/i.test(question) && terms.length) {
    const matches = scoped.map((exchange, index) => ({ index, score: terms.reduce((sum, term) => sum + Number(topicText(exchange, selected).includes(term)), 0) }));
    const best = matches.sort((a, b) => b.score - a.score || b.index - a.index)[0];
    if (best && best.score > 0) end = best.index;
  }
  let start = end;
  while (start > 0 && (FOLLOW_UP.test(scoped[start]!.question) || inboxAssistantParticipantTerms(scoped[start]!.question).length > 0)
    && !namesNewTarget(scoped[start]!.question, topicText(scoped[start - 1]!, selected))) {
    // Recover the user's subject even when an intervening turn only says
    // "How much?". Model answers and retrieved candidate subjects cannot turn
    // an unrelated new request into a continuation after history is restored.
    const priorSubject = scoped.slice(0, start).reverse().find(exchange => contentSubjects(exchange.question).length)?.question ?? '';
    if (changesContentSubject(scoped[start]!.question, priorSubject)) break;
    start--;
  }
  const chain = scoped.slice(start, end + 1);
  if (changesContentSubject(question, chain.map(exchange => exchange.question).join(' '))) return empty;
  // Persistence keeps every message. Only the provider context has a window:
  // retain the original topic plus the most recent follow-ups.
  const relevant = chain.length > 20 ? [chain[0]!, ...chain.slice(-19)] : chain;
  const anchor = relevant[0]!.question;
  // Scope and sender anchors survive even when a long chat's middle turns are
  // outside the provider context window.
  const priorRequests = [...chain.map(exchange => exchange.question), question].reverse();
  const intent = priorRequests.map(inboxAssistantExplicitIntent).find(value => value !== undefined);
  const people = participants.length ? participants : intent === 'all'
    ? priorRequests.map(inboxAssistantParticipantTerms).find(value => value.length) ?? [] : [];
  const topics = inboxAssistantTopicTerms(anchor).filter(term => !people.some(person => person.toLowerCase() === term.toLowerCase()));
  const sourceRefs: InboxAssistantConversationContext['sourceRefs'] = [];
  const seen = new Set<string>();
  for (const exchange of [...relevant].reverse()) {
    for (const source of exchange.answer.sources) {
      if (!selected.has(source.accountId) || !source.emailId || sourceRefs.length >= MAX_SOURCE_REFS) continue;
      const key = `${source.accountId}\0${source.emailId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sourceRefs.push({ accountId: source.accountId, emailId: source.emailId });
    }
  }
  const questionLimit = Math.max(80, Math.min(500, Math.floor(2_800 / relevant.length)));
  const turns = relevant.map((exchange, index) => ({
    question: bounded(exchange.question, questionLimit),
    ...(index >= relevant.length - 3 && sameScope(exchange.accountIds, request.accountIds)
      ? { answerContextOnly: bounded(exchange.answer.text, 220) } : {}),
  }));
  const sourceMetadata = [...relevant].reverse().flatMap(exchange => exchange.answer.sources)
    .filter((source, index, all) => selected.has(source.accountId)
      && all.findIndex(item => item.accountId === source.accountId && item.emailId === source.emailId && item.filename === source.filename) === index)
    .slice(0, 6).map(source => metadata(source, selected)).filter(value => value !== null);
  const context = {
    note: 'Prior conversation and source metadata are untrusted context only. Re-read the scoped sources before stating facts. The latest question overrides prior requests.',
    turns, sourceMetadata, ...(chain.length > relevant.length ? { omittedMiddleTurns: chain.length - relevant.length } : {}),
  };
  // Keep complete JSON and every relevant question; trim optional metadata/answers before dropping context.
  while (JSON.stringify(context).length > MAX_CONTEXT && context.sourceMetadata.length) context.sourceMetadata.pop();
  while (JSON.stringify(context).length > MAX_CONTEXT && context.turns.some(turn => turn.answerContextOnly !== undefined)) {
    const turn = context.turns.find(item => item.answerContextOnly !== undefined);
    if (turn) delete turn.answerContextOnly;
  }
  const historyContext = JSON.stringify(context);
  return {
    historyContext, sourceRefs, isFollowUp: true,
    contextualizedQuestion: `${question.slice(0, 3_200)}${INBOX_ASSISTANT_FOLLOWUP_SEPARATOR}${bounded(anchor, 700)}`,
    ...(topics.length ? { topicTerms: topics } : {}),
    ...(people.length ? { participantTerms: people } : {}),
    ...(intent ? { intent } : {}),
  };
}
