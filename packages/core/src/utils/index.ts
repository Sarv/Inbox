// Core utilities

export * from './id';
export * from './message-id';
export * from './uid-validity';
export * from './logger';
export * from './validators';
export * from './provider';
export * from './host-match';
export * from './smtp-config';
export * from './app-links';
export * from './link-wrappers';
export * from './meeting-link';
export * from './oauth-imap-presets';
export * from './gmail-labels';
export * from './category-authority';
export * from './role-address';
export * from './damaged-text';
export * from './timeout';
export * from './atomic-file';
export * from './trailing-slash';
export * from './trim-chars';
export * from './truncate-middle';
export * from './fold-text';
export * from './tracker-image';
export * from './address-tokens';
export * from './error-class-name';
export * from './error-diagnostic';
export * from './user-facing-error';
export * from './bare-origin';
export * from './bearer-retry';
export * from './abortable-operation';
export * from './connect-timeout';
export * from './deferred-fetch-error';
export * from './event-loop';
export * from './flush-scheduler';
export * from './byte-budget';
export * from './json-size';
export * from './blocklist-prefs';
export * from './circuit-breaker';
export * from './db-compaction';
export * from './folder-counts';
export * from './folder-drift';
export * from './sync-watermark';
export * from './stale-flags';
export * from './format-bytes';
export * from './log-aggregator';
export * from './log-text';
export * from './log-labels';
export * from './log-paths';
export * from './tags';
export * from './category-slug';
export * from './label-name';
export * from './label-folders';
export * from './ai-actions';
export * from './tls';
export * from './certificate-inspection';
export * from './connection-security';
export * from './filters';
export * from './ai-error';
export * from './calendar';
export * from './email-address';
export * from './reply-address';
export * from './sender-name';
export * from './telemetry-scrub';
export * from './unsubscribe';
export * from './attachment-kind';
export * from './attachment-content';
export * from './bulk-mail';
export * from './safe-path';
export * from './regular-file';
export * from './sealed-bytes';
export * from './mail-parse';
export * from './parse-mail';
export * from './html-text';
export * from './quoted-text';
export * from './conversation-membership';
export * from './thread-order';
export * from './first-split';
export * from './fnv1a';
export * from './sarv-api-error';
export * from './cid-images';
export * from './attachment-parts';
export * from './empty-body';
export * from './message-source';
export * from './plain-text-html';
export * from './signature-hiding';
export * from './inline-images';
export * from './remote-image-requests';
export * from './image-allowlist';
export * from './sender-identity-policy';
export * from './lru-cache';
export * from './ai-categories';
export * from './failed-authentication';
export * from './automated-sender';
export * from './single-flight';
export * from './mutex';

// The email-security rules — sender spoofing, origin IP, the spam scorer and
// its verdict codec — were extracted to
// `@sarv-in/mailguard` so they could be maintained (and contributed to)
// as an open-source library. Re-exported here, under the names they always
// had, because every caller in this repo imports them from `@sarvinbox/core`
// and the move changed nothing about what they do.
export {
  assessSender,
  assessSpamSignals,
  domainOfAddress,
  domainsInText,
  extractAuthHeaderBlock,
  extractOriginIp,
  isFreemailAddress,
  isPublicIp,
  isSpamScore,
  linkDomains,
  normalizeIp,
  originIpFromAuthHeaders,
  originIpFromReceived,
  parseSpamReasons,
  registrableDomain,
  spamVerdict,
  stageOfReason,
  DATE_SKEW_SECONDS,
  LINK_DOMAINS_MAX,
  SPAM_HEADER_NAMES,
  SPAM_THRESHOLD,
  SUSPICIOUS_THRESHOLD,
  type LinkDomainsOptions,
  type OriginIpSources,
  type PhishingReason,
  type SpamAssessment,
  type SpamReason,
  type SpamReasonId,
  type SpamSignalInput,
  type SpamVerdict,
} from '@sarv-in/mailguard';

// The reputation, BIMI and favicon seams post-date the extraction above and
// keep a module of their own: each is the Inbox side of a library entry —
// the DNSBL operator names the shield shows, the cached brand-logo contract,
// the avatar fetch policy — not a bare re-export.
export * from './spam-reputation';
export * from './bimi';
export * from './favicon';
export * from './public-destination';
export * from './asar-path';
export * from './ai-provider-auth';
export * from './loopback';
export * from './html-escape';
export * from './server-classification';
export * from './spam-protection';
export * from './same-company';
