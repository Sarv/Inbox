import type { AgentDecision } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';

/**
 * The part of an account's storage that says which drafts the AI wrote by itself
 * (`agentDraftKeysForThread`): these Message-IDs. Spread it into a hand-written
 * storage whose test deletes "the drafts of this conversation", which are the
 * AI's own and never one the user saved.
 */
export const agentWrote = (...messageIds: string[]) => ({
  getRepositories: () => ({
    agent: { agentDraftKeysForThread: (_threadId: string) => messageIds.map((id) => id.replace(/[<>]/g, '').toLowerCase()) },
  }),
});

/** The same, for a real account database: a decision of the AI on `emailId` whose draft this is. */
export async function recordAgentDraft(storage: SQLiteStorage, threadId: string, emailId: string, messageId: string): Promise<void> {
  const { agent } = storage.getRepositories();
  const id = `decision-of-${messageId}`;
  await agent.saveDecision({ id, emailId, threadId, senderAddress: null, proposedAction: 'reply', confidence: 1, status: 'auto', proposedAt: 1 } as unknown as AgentDecision);
  agent.recordDecisionDraftMessageId(id, messageId);
}
