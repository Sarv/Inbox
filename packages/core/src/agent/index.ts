// Email Agent Module

export { EmailAgent, type EmailAgentDeps } from './email-agent';
export { BehaviorAnalyzer, type BehaviorAnalyzerConfig } from './behavior-analyzer';
export { BehaviorIntelligence, type BehaviorIntelligenceDeps } from './behavior-intelligence';
export { UnifiedPipeline, isLearnableAction, MIN_LEARNED_EMAILS, type LearnedHabit, type UnifiedPipelineDeps, type UnifiedPipelineConfig, type PipelineResult } from './unified-pipeline';
export { greetingOf, signOffOf } from './reply-style-lines';
export { ReplyStyleAnalyzer, type ReplyStyleProfile } from './reply-style-analyzer';
export {
  AgentReplyDrafter,
  DEFAULT_PLAN_TEMPLATE,
  DEFAULT_DRAFT_TEMPLATE,
  type ReplyDrafterDeps,
  type DraftResult,
  type ThreadMessage,
} from './reply-drafter';
export * from './signals';
export {
  stripThinkingTags,
  stripMarkdownFences,
  cleanLLMJsonResponse,
  escapeUnescapedControlCharsInJsonStrings,
  tryParseLLMJson,
  salvageJsonArray,
  salvageJsonArrayWithDiagnostics,
  extractBalancedJsonArray,
} from './llm-response-utils';
export type { SalvageDiagnostics } from './llm-response-utils';
export { parseLLMJsonArray, salvageDiagnosticsSummary, type LLMJsonArrayParse } from './llm-json-array';
export {
  applySecurityGate,
  buildCategorizationPrompt,
  buildEmailText,
  buildSecurityContext,
  formatSecurityLines,
  validateCategorizationResponse,
  callAIProvider,
  callAIWithRetry,
  SarvApiError,
  DECEPTION_REASON_IDS,
  JUDGEMENT_CATEGORIES,
  MAX_API_RETRIES,
  DEFAULT_CATEGORIZATION_TEMPLATE,
  PHISHING_PROMPT,
  SPAM_PROMPT,
  type AIProviderConfig,
  type SarvErrorCode,
  type EmailSecurityContext,
  type EnrichedEmail,
  type GateableResult,
  type SecuritySourceRow,
  type SenderSignals,
  type CategoryDef,
  type CategorizationResult,
} from './categorization-utils';
export {
  callAIChat,
  callAIChatWithRetry,
  type AIChatMessage,
  type AIChatRequest,
  type AIChatResult,
  type AIToolCall,
  type AIToolDefinition,
} from './ai-chat';
export {
  MAX_AGENT_FAILURES,
  classifyCategorizationPass,
  decideCategorizationAction,
  strikeLimitFor,
  type CategorizationPass,
  type CategorizationOutcome,
  type CategorizationAction,
} from './categorization-outcome';

export { formatSenderBehaviorFacts, SENDER_BEHAVIOR_GUIDANCE, SENDER_BEHAVIOR_UNAVAILABLE, type SenderBehaviorSignals } from './sender-behavior-context';
