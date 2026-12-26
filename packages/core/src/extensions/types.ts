/**
 * Extension System Types
 *
 * Core type definitions for the Sarv Inbox extension system,
 * enabling VS Code-like extensibility.
 */

import type { WorkflowResult, PipelineEvent, EventHandler, Unsubscribe } from '../pipeline/types';
import type { EmailRecord } from '../types/models';

// ============================================================
// Extension Manifest Types
// ============================================================

/**
 * Extension manifest file structure (sarvinbox-extension.json)
 */
export interface ExtensionManifest {
  /** Unique identifier (lowercase, alphanumeric, hyphens) */
  id: string;

  /** Human-readable name */
  name: string;

  /** Semantic version (e.g., "1.0.0") */
  version: string;

  /** Description of what the extension does */
  description: string;

  /** Author name or organization */
  author: string;

  /** Author's email (optional) */
  authorEmail?: string;

  /** Repository URL (optional) */
  repository?: string;

  /** Homepage URL (optional) */
  homepage?: string;

  /** License identifier (e.g., "MIT", "Apache-2.0") */
  license?: string;

  /** Path to main entry point (relative to extension root) */
  main: string;

  /** Engine compatibility */
  engines: {
    /** Required Sarv Inbox version (semver range) */
    sarvinbox: string;
  };

  /** Required permissions */
  permissions: ExtensionPermission[];

  /** Extension contributions */
  contributes?: ExtensionContributions;

  /** Keywords for search/discovery */
  keywords?: string[];

  /**
   * The shelf this extension sits on in the catalogue, e.g. `productivity`.
   *
   * Free text as far as an author is concerned; it is folded onto the known
   * list in `categories.ts` before anything is drawn, and anything
   * unrecognised becomes `other`. Purely a browsing aid — it grants nothing
   * and restricts nothing.
   */
  category?: string;

  /** Extension icon path (optional) */
  icon?: string;

  /**
   * Pictures of the extension doing its job, shown before install.
   *
   * A permission list and a one-line description do not tell a reader what an
   * extension will look like once it is running, so people install one to find
   * out and then go looking for whatever changed. A picture answers that in
   * the time it takes to glance at it.
   *
   * Optional, and only ever decoration: nothing here is used to decide what an
   * extension may do. URLs are re-checked against the registry host allowlist
   * before anything is loaded, so listing one cannot turn into a request to an
   * arbitrary server.
   */
  screenshots?: ExtensionScreenshot[];

}

/** One picture of the extension in use. */
export interface ExtensionScreenshot {
  /** Absolute https URL of the image. */
  url: string;

  /** One line saying what is being shown. Also the image's alt text. */
  caption?: string;
}

/**
 * Extension contributions - what the extension provides
 */
export interface ExtensionContributions {
  /** Workflow contributions */
  workflows?: WorkflowContribution[];

  /** Settings contributions */
  settings?: SettingContribution[];

  /** Event subscriptions */
  events?: string[];

  /** UI panels the extension renders inside the app */
  panels?: PanelContribution[];

  /** App features this extension can serve (see `CapabilityContribution`) */
  capabilities?: CapabilityContribution[];
}

/**
 * An app feature this extension offers to serve.
 *
 * This is what lets the app stop naming extensions. Summarising a thread used
 * to be an IPC handler that asked for the `email-summarization` extension by
 * id: the feature and the one extension that implemented it were the same
 * thing, so a second implementation was unpublishable and removing the first
 * broke the app. Now the app asks for the CAPABILITY, any extension may
 * declare it, and none is special.
 *
 * The declaration lives in the manifest rather than being registered at
 * runtime so it is visible before a line of extension code has run — reviewable
 * in the repository, and shown to the reader alongside the permissions.
 */
export interface CapabilityContribution {
  /**
   * What this serves, e.g. `thread.summarize`. Capability ids the app itself
   * asks for are listed in docs/EXTENSIONS.md; an extension may also invent
   * its own for another extension to call.
   */
  id: string;

  /** The name on `context.exports` that implements it. */
  export: string;

  /** Highest wins when more than one active extension declares the same id. */
  priority?: number;

  /** One line for the settings UI, e.g. "Summarises threads with AI". */
  description?: string;
}

/**
 * Where a panel is shown.
 *
 * 'sidebar' — a column beside the open message, for something the reader wants
 *             alongside the mail (a tracker, an order, a ticket).
 * 'modal'   — a dialog over the app, for a task with a beginning and an end.
 *
 * Deliberately not a third option that renders inside the message body. A panel
 * drawn there is indistinguishable from the message's own content, which is
 * exactly the confusion a phishing mail wants; keeping extension UI outside the
 * body is what lets the reader tell the app apart from the mail.
 */
export type PanelSurface = 'sidebar' | 'modal';

/**
 * A panel contribution — an HTML page the extension ships, rendered by the app.
 *
 * The page is served from the extension's own folder over a privileged scheme
 * and loaded into a sandboxed iframe: no Node, no app internals, no access to
 * the renderer's DOM. Everything it can do it asks for over the panel bridge,
 * and every one of those requests is permission-checked in main.
 */
export interface PanelContribution {
  /** Panel id, scoped to the extension. Lowercase alphanumeric with hyphens. */
  id: string;

  /** Title shown in the panel header */
  title: string;

  /**
   * The HTML file to load, relative to the extension folder.
   * Resolved inside that folder; a path that escapes it is refused.
   */
  entry: string;

  /** Where the panel is rendered */
  surface: PanelSurface;

  /** Icon path relative to the extension folder (SVG) */
  icon?: string;

  /** One line describing what the panel is for */
  description?: string;

  /**
   * Open the panel automatically when a message is open, rather than waiting
   * for the reader to ask for it. Sidebar panels only.
   */
  autoOpen?: boolean;

  /** Preferred sidebar width in px. Clamped to what the window can give. */
  width?: number;
}

/**
 * Workflow contribution declaration
 */
export interface WorkflowContribution {
  /** Workflow ID (scoped to extension) */
  id: string;

  /** Human-readable name */
  name: string;

  /** Description */
  description?: string;

  /** Priority (lower = runs first) */
  priority: number;

  /** Whether this workflow requires AI */
  requiresAI?: boolean;

  /**
   * Re-run this workflow once the message body has been fetched.
   *
   * Bodies are fetched lazily AFTER `email:synced`, so a workflow that reads
   * `cleanBody`/`rawBody` sees an empty body on the arrival pass. Setting this
   * makes the host run the workflow again on `email:body-ready`. Such a
   * workflow MUST be idempotent — it will see the same message twice.
   */
  requiresBody?: boolean;

  /** Whether to run in background */
  runInBackground?: boolean;

  /** Default enabled state */
  enabledByDefault?: boolean;
}

/**
 * Setting contribution declaration
 */
export interface SettingContribution {
  /** Setting key (scoped to extension: "extension-id.setting-name") */
  key: string;

  /** Setting type */
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';

  /** Default value */
  default: unknown;

  /** Human-readable description */
  description: string;

  /** Enum values (for string type) */
  enum?: string[];

  /** Minimum value (for number type) */
  minimum?: number;

  /** Maximum value (for number type) */
  maximum?: number;
}

// ============================================================
// Permission Types
// ============================================================

/**
 * Available extension permissions
 */
export type ExtensionPermission =
  | 'email:read'      // Read email content (subject, body, headers)
  | 'email:label'     // Modify labels/categories
  | 'email:flag'      // Modify flags (read, starred, etc.)
  | 'email:move'      // Move emails between folders
  | 'email:delete'    // Delete emails (requires user confirmation)
  | 'ai:use'          // Access AI services for analysis
  | 'storage:local'   // Store extension-specific data
  | 'network:fetch'   // Reach the public internet, through context.network
  | 'settings:read'   // Read user settings
  | 'settings:write'  // Modify user settings
  | 'ui:notify'       // Surface a notification card in the app window
  | 'ui:panel'        // Render its own UI panel inside the app window
  | 'security:scan-attachments' // Submit selected attachments to the configured scanner
  | 'security:scan-body'; // Submit an email body with separate, explicit consent

/**
 * Permission metadata
 */
export interface PermissionInfo {
  id: ExtensionPermission;
  name: string;
  description: string;
  dangerous: boolean;
  requiresConfirmation: boolean;
}

/**
 * Permission definitions with metadata
 */
export const PERMISSION_INFO: Record<ExtensionPermission, PermissionInfo> = {
  'email:read': {
    id: 'email:read',
    name: 'Read Emails',
    description: 'Read email content including subject, body, and headers',
    dangerous: false,
    requiresConfirmation: false,
  },
  'email:label': {
    id: 'email:label',
    name: 'Modify Labels',
    description: 'Add or remove labels and categories from emails',
    dangerous: false,
    requiresConfirmation: false,
  },
  'email:flag': {
    id: 'email:flag',
    name: 'Modify Flags',
    description: 'Mark emails as read, starred, or change other flags',
    dangerous: false,
    requiresConfirmation: false,
  },
  'email:move': {
    id: 'email:move',
    name: 'Move Emails',
    description: 'Move emails between folders',
    dangerous: true,
    requiresConfirmation: true,
  },
  'email:delete': {
    id: 'email:delete',
    name: 'Delete Emails',
    description: 'Permanently delete emails',
    dangerous: true,
    requiresConfirmation: true,
  },
  'ai:use': {
    id: 'ai:use',
    name: 'Use AI Services',
    description: 'Access AI for email analysis and categorization',
    dangerous: false,
    requiresConfirmation: false,
  },
  'storage:local': {
    id: 'storage:local',
    name: 'Local Storage',
    description: 'Store extension-specific data locally',
    dangerous: false,
    requiresConfirmation: false,
  },
  'network:fetch': {
    id: 'network:fetch',
    name: 'Network Access',
    description: 'Send and receive data over the internet',
    dangerous: true,
    requiresConfirmation: true,
  },
  'settings:read': {
    id: 'settings:read',
    name: 'Read Settings',
    description: 'Read user preferences and settings',
    dangerous: false,
    requiresConfirmation: false,
  },
  'settings:write': {
    id: 'settings:write',
    name: 'Write Settings',
    description: 'Modify user preferences and settings',
    dangerous: true,
    requiresConfirmation: true,
  },
  'ui:notify': {
    id: 'ui:notify',
    name: 'Show Notifications',
    description: 'Show a notification card in the app window',
    dangerous: false,
    requiresConfirmation: false,
  },
  'ui:panel': {
    id: 'ui:panel',
    name: 'Show Its Own Panels',
    description: 'Render its own pages beside your mail and in dialogs',
    dangerous: false,
    requiresConfirmation: false,
  },
  'security:scan-attachments': {
    id: 'security:scan-attachments',
    name: 'Scan Attachments',
    description: 'Send selected attachments to your configured antivirus service',
    dangerous: true,
    requiresConfirmation: true,
  },
  'security:scan-body': {
    id: 'security:scan-body',
    name: 'Scan Email Bodies',
    description: 'Send an email body to your configured antivirus service with separate consent',
    dangerous: true,
    requiresConfirmation: true,
  },
};

// ============================================================
// Extension Lifecycle Types
// ============================================================

/**
 * Extension activation state
 */
export enum ExtensionState {
  /** Not yet loaded */
  UNLOADED = 'unloaded',
  /** Loading in progress */
  LOADING = 'loading',
  /** Loaded but not activated */
  LOADED = 'loaded',
  /** Activating in progress */
  ACTIVATING = 'activating',
  /** Active and running */
  ACTIVE = 'active',
  /** Deactivating in progress */
  DEACTIVATING = 'deactivating',
  /** Deactivated */
  DEACTIVATED = 'deactivated',
  /** Error state */
  ERROR = 'error',
  /** Disabled by user */
  DISABLED = 'disabled',
}

/**
 * Extension runtime information
 */
export interface ExtensionInfo {
  /** Extension manifest */
  manifest: ExtensionManifest;

  /** Current state */
  state: ExtensionState;

  /** Whether enabled by user */
  enabled: boolean;

  /** Installation path */
  path: string;

  /** Error message if in error state */
  error?: string;

  /**
   * Its code was not started because the app kept dying while starting extensions. Not a
   * fault of this extension as far as anyone knows: turning extensions back on starts it.
   */
  heldBack?: boolean;

  /**
   * It is running, but its own code has kept failing since it started: how often, and when
   * last (epoch milliseconds). Absent until that has happened a few times.
   */
  problems?: { count: number; lastAt: number };

  /** Activation timestamp */
  activatedAt?: number;

  /** Registered workflow IDs */
  workflowIds: string[];

  /** Event subscriptions */
  subscriptions: Unsubscribe[];
}

// ============================================================
// Extension Context Types
// ============================================================

/** What an extension can ask of `context.network.fetch`. */
export interface ExtensionNetworkRequest {
  /** Defaults to `GET`. */
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** How long to wait for the answer and for its body, each. Capped by the host. */
  timeoutMs?: number;
}

/** A completed request as main returns it: plain data, because it crosses a boundary. */
export interface ExtensionNetworkResult {
  ok: boolean;
  status: number;
  statusText: string;
  /** The URL that answered, after any redirects. */
  url: string;
  /** Lower-cased names; a repeated header is joined with `, `. */
  headers: Record<string, string>;
  body: Uint8Array;
}

/** The same result as an extension reads it, using the names `fetch` uses. */
export interface ExtensionNetworkResponse extends Omit<ExtensionNetworkResult, 'body'> {
  /** The whole body has already arrived, so unlike `fetch` these are not promises. */
  text(): string;
  json<T = unknown>(): T;
  bytes(): Uint8Array;
}

/**
 * The network, as an extension reaches it: `https` to public addresses only, no
 * cookies, sized and timed by the host.
 */
export interface ExtensionNetwork {
  /**
   * Rejects without `network:fetch`, for a destination the host refuses, and on
   * a real network failure. An answer of any status resolves.
   */
  fetch(url: string, options?: ExtensionNetworkRequest): Promise<ExtensionNetworkResponse>;
}

/**
 * Context passed to extension's activate function
 * This is the API surface available to extensions
 */
export interface ExtensionContext {
  /** Extension manifest */
  readonly manifest: ExtensionManifest;

  /**
   * Not a usable directory. Extension code has no filesystem: this only says
   * which extension the storage belongs to, and stays so older code that builds
   * a path from it reaches the clear refusal on `require('fs')` rather than a
   * crash on `undefined`. Keep data in `context.storage`.
   */
  readonly storagePath: string;

  /** Register a workflow */
  registerWorkflow(workflow: ExtensionWorkflow): void;

  /** Unregister a workflow */
  unregisterWorkflow(workflowId: string): void;

  /** Event bus for subscribing to events */
  readonly events: ExtensionEventBus;

  /** Local storage for extension data */
  readonly storage: ExtensionStorage;

  /** AI client (if ai:use permission granted) */
  readonly ai?: ExtensionAI;

  /** Settings access */
  readonly settings: ExtensionSettings;

  /**
   * The only way an extension reaches the network. Refuses without `network:fetch`.
   * `fetch`, `XMLHttpRequest`, `WebSocket` and the rest exist in the sandbox and
   * are blocked there, so nothing an extension sends goes unseen by the app.
   */
  readonly network: ExtensionNetwork;

  /**
   * Reading and changing mail, each method gated on its own permission.
   *
   * The counterpart to a workflow result: a workflow acts on arrival, this acts
   * whenever the extension decides to.
   */
  readonly mail: ExtensionMail;

  /** Antivirus scans of targets issued for the message open in the app. */
  readonly security: ExtensionSecurity;

  /** Notification cards shown in the app window (if ui:notify granted) */
  readonly ui: ExtensionUI;

  /** Logger */
  readonly log: ExtensionLogger;

  /** Disposables to clean up on deactivation */
  subscriptions: Unsubscribe[];

  /**
   * API this extension offers to the rest of the app, set during `activate`.
   *
   * Reached by the host through `getExtensionExports(id)` — that is how the app
   * calls into an extension on demand (see `contributes.capabilities`) rather
   * than waiting for a workflow to run over a message. Declared here and
   * not only on the implementation class because an extension is written
   * against THIS interface: without it, assigning exports needs a cast, and a
   * cast is where the export contract stops being checked.
   */
  exports: Record<string, unknown>;
}

/** Opaque scan target issued by the host; it never contains message bytes. */
export interface AntivirusScanTarget {
  targetId: string;
  kind: 'attachment' | 'email-body';
  displayName: string;
  byteLength: number | null;
  unavailableReason?: string;
}

/** Public scanner setup. Credentials stay in the app's credential store. */
export interface AntivirusSetupStatus {
  endpoint: string;
  configured: boolean;
  enabled: boolean;
  /** Session credentials remain only in main-process memory and disappear on quit. */
  credentialStorage?: 'os-keychain' | 'session';
  /** Saved credentials exist but cannot be opened; fresh session sign-in is available. */
  savedCredentialsLocked?: boolean;
  /**
   * The scanner refused the saved credential (401/403) the last time this
   * session asked it, and that credential is still the saved one. Signing in
   * again may replace it.
   */
  signInRejected?: boolean;
  operator?: string;
  region?: string;
  privacyPolicyUrl?: string;
  privacyTermsVersion?: string;
  scanPolicyVersion?: string;
  allowedAccountIds: string[];
  allowBody: boolean;
  metadataRetentionSeconds?: number;
  contentLifetimeSeconds?: number;
  resultLifetimeSeconds?: number;
  accounts?: Array<{ id: string; name: string; email: string }>;
  developmentOnly?: boolean;
  error?: string;
}

/** A scan's public progress and results, without transport credentials. */
export interface AntivirusScanJob {
  id: string;
  state: 'preparing' | 'uploading' | 'queued' | 'scanning' | 'completed' | 'cancelled' | 'error' | 'expired';
  items: Array<{
    targetId: string;
    displayName: string;
    kind: 'attachment' | 'email-body';
    status: 'pending' | 'no-threat-detected' | 'threat-detected' | 'incomplete' | 'error';
    reason?: string;
    signatures?: string[];
    sha256?: string;
    bytes?: number;
    completedAt?: string;
    engine?: {
      name: string;
      version: string;
      signatureVersion: string;
      signaturesUpdatedAt: string;
      scanPolicyVersion: string;
    };
  }>;
  error?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export interface AntivirusScanSubmitOptions {
  /** Explicit consent for this submission to include an email body. */
  includeBodyConsent?: boolean;
}

/** The host owns retrieval, upload, credentials and scan job ownership. */
export interface ExtensionSecurity {
  getTargets(): Promise<AntivirusScanTarget[]>;
  getSetup(): Promise<AntivirusSetupStatus>;
  openSetup(): Promise<void>;
  submit(targetIds: string[], options?: AntivirusScanSubmitOptions): Promise<AntivirusScanJob>;
  get(jobId: string): Promise<AntivirusScanJob>;
  cancel(jobId: string): Promise<AntivirusScanJob>;
}

/**
 * Simplified workflow interface for extensions
 */
export interface ExtensionWorkflow {
  /** Workflow ID (will be prefixed with extension ID) */
  id: string;

  /** Human-readable name */
  name: string;

  /** Description */
  description?: string;

  /** Priority (lower = runs first, default: 50) */
  priority?: number;

  /** Whether this workflow requires AI */
  requiresAI?: boolean;

  /**
   * Re-run once the body has been fetched (see WorkflowContribution). The
   * workflow must be idempotent: it sees the message on arrival AND again when
   * the body lands.
   */
  requiresBody?: boolean;

  /** Whether to run in background */
  runInBackground?: boolean;

  /** Whether enabled (default: true) */
  enabled?: boolean;

  /** Filter function - return true if workflow should process this email */
  shouldProcess: (email: EmailRecord) => boolean | Promise<boolean>;

  /** Process the email */
  process: (email: EmailRecord, ctx: WorkflowExecutionContext) => Promise<ExtensionWorkflowResult>;
}

/**
 * Context available during workflow execution
 */
export interface WorkflowExecutionContext {
  /** AI client (if permission granted) */
  ai?: ExtensionAI;

  /** Access to previous workflow results */
  previousResults: Map<string, WorkflowResult>;

  /** Abort signal for cancellation */
  abortSignal?: AbortSignal;

  /** Logger */
  log: ExtensionLogger;
}

/**
 * Simplified workflow result for extensions
 */
export interface ExtensionWorkflowResult {
  /** Whether processing succeeded */
  success: boolean;

  /** Modifications to apply to email */
  modifications?: {
    aiCategory?: string;
    aiCategories?: string[];
    aiConfidence?: number;
    aiSummary?: string;
    labels?: string[];
  };

  /** Labels to add */
  labelsToAdd?: string[];

  /** Labels to remove */
  labelsToRemove?: string[];

  /** Skip remaining workflows */
  skipRemaining?: boolean;

  /** Error if failed */
  error?: Error;

  /** Additional metadata */
  metadata?: Record<string, unknown>;
}

/**
 * Event bus interface exposed to extensions
 */
export interface ExtensionEventBus {
  /** Subscribe to an event */
  on<T extends PipelineEvent>(eventType: T['type'], handler: EventHandler<T>): Unsubscribe;

  /** Subscribe to an event once */
  once<T extends PipelineEvent>(eventType: T['type'], handler: EventHandler<T>): void;
}

/**
 * Local storage interface for extensions
 */
export interface ExtensionStorage {
  /** Get a value */
  get<T>(key: string): Promise<T | undefined>;

  /** Set a value */
  set<T>(key: string, value: T): Promise<void>;

  /** Delete a value */
  delete(key: string): Promise<void>;

  /** Get all keys */
  keys(): Promise<string[]>;

  /** Clear all extension data */
  clear(): Promise<void>;
}

/**
 * AI completion options
 */
export interface AICompletionOptions {
  /** System prompt for the AI */
  systemPrompt: string;
  /** User prompt/message */
  userPrompt: string;
  /** Maximum tokens in response */
  maxTokens?: number;
}

/**
 * AI interface exposed to extensions
 */
export interface ExtensionAI {
  /** Categorize an email */
  categorize(email: EmailRecord): Promise<AICategorizationResult>;

  /** Generate reply suggestions */
  generateReplySuggestions(email: EmailRecord): Promise<string[]>;

  /** Summarize content */
  summarize(content: string): Promise<string>;

  /** Extract action items */
  extractActionItems(email: EmailRecord): Promise<string[]>;

  /** Check if AI is available */
  isAvailable(): boolean;

  /** Generic completion API for custom prompts */
  complete(options: AICompletionOptions): Promise<string>;
}

/**
 * AI categorization result
 */
export interface AICategorizationResult {
  /** Primary category */
  category: string;

  /** All applicable categories */
  categories: string[];

  /** Confidence score (0-1) */
  confidence: number;

  /** Brief explanation */
  reasoning?: string;
}

/**
 * Settings interface for extensions
 */
export interface ExtensionSettings {
  /** Get a setting value */
  get<T>(key: string): T | undefined;

  /** Get a setting value with default */
  get<T>(key: string, defaultValue: T): T;

  /** Update a setting value */
  update(key: string, value: unknown): Promise<void>;

  /** Check if setting exists */
  has(key: string): boolean;
}

/**
 * Logger interface for extensions
 */
export interface ExtensionLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

// ============================================================
// Extension UI Types
// ============================================================

/**
 * One labelled value on a notification card.
 *
 * `copyable` renders a copy button next to the value — the reason this exists:
 * an extension that extracts something the user must paste elsewhere (a
 * one-time passcode, a tracking number, a reference id) should not make them
 * open the mail and select the text by hand.
 */
export interface ExtensionUIField {
  /** Field label, e.g. "Code" */
  label: string;

  /** Field value, rendered verbatim (never as HTML) */
  value: string;

  /** Show a copy-to-clipboard button for this value */
  copyable?: boolean;

  /** Render in a larger monospace face — for codes and reference numbers */
  emphasis?: boolean;
}

/**
 * A notification card an extension asks the app to show.
 *
 * This is the ONLY way an extension reaches the renderer. It is deliberately
 * declarative (no markup, no scripts, no styling) so the app can render it with
 * its own design system and an extension can never inject DOM into the window.
 */
export interface ExtensionUINotification {
  /** Stable id — re-notifying with the same id replaces the visible card */
  id: string;

  /** Card title, e.g. "Verification code" */
  title: string;

  /** Optional supporting line, e.g. the sender name */
  body?: string;

  /** Labelled values rendered as rows on the card */
  fields?: ExtensionUIField[];

  /**
   * UTC epoch milliseconds at which the information stops being useful. The
   * card renders a live countdown to this moment and dismisses itself when it
   * passes. Omit for a card that has no natural expiry.
   */
  expiresAt?: number;

  /** Auto-dismiss after this many ms. Ignored when `expiresAt` is set. */
  timeoutMs?: number;

  /** Email this card refers to; clicking the card opens it */
  emailId?: string;

  /** Account owning `emailId`, for the cross-account open path */
  accountId?: string;
}

/**
 * Something the reader did to a card, reported back to the extension that
 * raised it.
 *
 * A card is one-way without this: the extension puts a value on screen and
 * never learns whether it was used. That gap is what stops an extension doing
 * the obvious follow-up — a verification code that has been copied has served
 * its purpose, and the mail carrying it can be marked read without the reader
 * ever opening it.
 *
 * `notificationId` is the extension's OWN id for the card, not the namespaced
 * one the renderer holds: an extension should never have to know the host
 * namespaces its ids.
 */
export interface ExtensionUIAction {
  /** The card's id, exactly as the extension passed it to `notify`. */
  notificationId: string;

  /**
   * What happened.
   *  - `copy` — a field's copy button was pressed
   *  - `dismiss` — the reader closed the card by hand
   *  - `expire` — the card ran out its `expiresAt`/`timeoutMs` and left
   *  - `open` — the reader followed the card to its message
   */
  action: 'copy' | 'dismiss' | 'expire' | 'open';

  /** For `copy`: the index into `fields` that was copied. */
  fieldIndex?: number;

  /** For `copy`: that field's label, so a handler need not re-index. */
  fieldLabel?: string;

  /** The card's `emailId`, carried through so a handler has it to hand. */
  emailId?: string;

  /** The card's `accountId`, carried through alongside `emailId`. */
  accountId?: string;

  /**
   * The account the reader is looking at right now, which is not necessarily
   * the account the card was raised from.
   *
   * One message delivered to two accounts is one message to the reader, so an
   * extension may well show a single card for it. When the reader then acts on
   * that card, the copy worth touching is the one in the mailbox on screen -
   * without this the extension can only guess, and would file the message in
   * whichever account happened to sync first. Absent when no single account is
   * selected (a unified view).
   */
  activeAccountId?: string;
}

/** What an extension registers with `ui.onAction`. */
export type ExtensionUIActionHandler = (action: ExtensionUIAction) => void | Promise<void>;

/**
 * Notification API exposed to extensions (requires `ui:notify`)
 */
export interface ExtensionUI {
  /** Show (or replace) a notification card */
  notify(notification: ExtensionUINotification): void;

  /** Dismiss a card early by id */
  dismiss(notificationId: string): void;

  /**
   * Hear about what the reader did to this extension's cards.
   *
   * Only this extension's own cards are reported: card ids are namespaced by
   * extension, so one extension cannot observe another's.
   *
   * Handlers are fire-and-forget. A handler that throws is logged and dropped;
   * it cannot fail the reader's click.
   *
   * @returns an unsubscribe function
   */
  onAction(handler: ExtensionUIActionHandler): Unsubscribe;

  /**
   * Open one of this extension's own panels (requires `ui:panel`).
   *
   * The id is the panel's id from `contributes.panels`. An extension may only
   * open a panel it declared itself.
   */
  openPanel(panelId: string): void;

  /** Open a message in the reader's window (requires `email:read`). */
  openMessage(emailId: string, accountId?: string): void;
}

// ============================================================
// Extension Mail API
// ============================================================

/**
 * The mail-mutation API on `ExtensionContext`.
 *
 * Until this existed an extension could only ASK for a change, by returning
 * `labelsToAdd`/`labelsToRemove` from a workflow — which meant it could act
 * only at the instant a message arrived, and never in response to anything the
 * reader did. This is the same set of effects, available at any time.
 *
 * Every method is gated on the permission named beside it, checked in the main
 * process against what the user approved at install time — the sandbox's copy
 * of the granted set is a convenience that makes an authoring mistake fail
 * where it was written, never the thing that decides. Every mutation is also
 * logged with the extension's id, so what an installed extension actually did
 * to the mailbox is answerable after the fact.
 *
 * Deliberately id-based rather than record-based: an extension passes the id it
 * was given and the host reads the row itself, so nothing an extension invents
 * about a message can reach storage.
 */
export interface ExtensionMail {
  /** Read one message, or null when it is not in any open mailbox. `email:read` */
  get(emailId: string): Promise<EmailRecord | null>;

  /** The folders of the account owning `emailId`, or of the active account. `email:read` */
  folders(accountId?: string): Promise<ExtensionMailFolder[]>;

  /** Mark read. Pushed to the server like any other read receipt. `email:flag` */
  markRead(emailId: string): Promise<void>;

  /** Mark unread. `email:flag` */
  markUnread(emailId: string): Promise<void>;

  /** Star. `email:flag` */
  star(emailId: string): Promise<void>;

  /** Unstar. `email:flag` */
  unstar(emailId: string): Promise<void>;

  /** Add a label/tag. `email:label` */
  addLabel(emailId: string, label: string): Promise<void>;

  /** Remove a label/tag. `email:label` */
  removeLabel(emailId: string, label: string): Promise<void>;

  /** Move to another folder, by folder id. `email:move` */
  move(emailId: string, folderId: string): Promise<void>;

  /**
   * Move to the account's trash folder. `email:delete`
   *
   * Never an expunge: an extension can put a message in the bin, and only the
   * reader empties it. An extension that could destroy mail outright would be
   * one bug away from an unrecoverable mailbox.
   */
  trash(emailId: string): Promise<void>;
}

/** A folder, in the subset an extension is shown. */
export interface ExtensionMailFolder {
  id: string;
  name: string;
  path: string;
  type?: string;
  accountId?: string;
}

// ============================================================
// Extension Host Types (Worker Thread Communication)
// ============================================================

/**
 * Message types for worker thread communication
 */
export type ExtensionHostMessage =
  | { type: 'activate'; extensionId: string; context: SerializedExtensionContext }
  | { type: 'deactivate'; extensionId: string }
  | { type: 'process-email'; requestId: string; workflowId: string; email: EmailRecord }
  | { type: 'event'; event: PipelineEvent }
  | { type: 'storage-result'; requestId: string; result: unknown }
  | { type: 'ai-result'; requestId: string; result: unknown }
  | { type: 'settings-result'; requestId: string; result: unknown };

/**
 * Response types from extension host
 */
export type ExtensionHostResponse =
  | { type: 'activated'; extensionId: string; workflowIds: string[] }
  | { type: 'deactivated'; extensionId: string }
  | { type: 'error'; extensionId: string; error: string }
  | { type: 'workflow-result'; requestId: string; result: ExtensionWorkflowResult }
  | { type: 'storage-request'; requestId: string; operation: string; args: unknown[] }
  | { type: 'ai-request'; requestId: string; operation: string; args: unknown[] }
  | { type: 'settings-request'; requestId: string; operation: string; args: unknown[] }
  | { type: 'log'; level: string; message: string; args: unknown[] };

/**
 * Serialized context for worker thread transfer
 */
export interface SerializedExtensionContext {
  manifest: ExtensionManifest;
  storagePath: string;
  permissions: ExtensionPermission[];
}

// ============================================================
// Extension Registry Types
// ============================================================

/**
 * Extension installation source
 */
export enum ExtensionSource {
  /**
   * Bundled with the application.
   *
   * Historical: nothing ships inside the app any more. Kept only so a profile
   * written by an older build can still be READ - the registry recognises such
   * a record and drops it, because the folder it points at no longer exists.
   */
  BUILTIN = 'builtin',
  /** Installed from local file */
  LOCAL = 'local',
  /** Installed from marketplace */
  MARKETPLACE = 'marketplace',
}

/**
 * Extension installation record
 */
export interface InstalledExtension {
  /** Extension ID */
  id: string;

  /** Installation source */
  source: ExtensionSource;

  /** Installation path */
  path: string;

  /** Installed version */
  version: string;

  /** Installation timestamp */
  installedAt: number;

  /** Whether enabled */
  enabled: boolean;

  /** User-granted permissions (subset of manifest permissions) */
  grantedPermissions: ExtensionPermission[];

  /** User settings for this extension */
  settings: Record<string, unknown>;
}

/**
 * Extension search/filter options
 */
export interface ExtensionFilter {
  /** Filter by enabled state */
  enabled?: boolean;

  /** Filter by source */
  source?: ExtensionSource;

  /** Filter by permission */
  hasPermission?: ExtensionPermission;

  /** Search by name/description */
  search?: string;
}

// ============================================================
// Builtin Extension Export Types
// ============================================================

/**
 * Email data structure for summarization
 */
export interface EmailForSummary {
  id: string;
  subject: string;
  fromAddress: string;
  fromName: string | null;
  toAddress: string;
  date: number;
  body: string;
}

/**
 * Thread summary result
 */
export interface ThreadSummaryResult {
  summary: string;
  key_points: string[];
  participants: string[];
  action_items?: string[];
  confidence: number;
}

/**
 * Single email summary result
 */
export interface EmailSummaryResult {
  summary: string;
  key_points: string[];
  action_items?: string[];
  confidence: number;
}

/**
 * The signatures behind the `thread.summarize` and `email.summarize`
 * capabilities.
 *
 * Named for what they DO, not for which extension does it. The app once asked
 * for the `email-summarization` extension by id, which made the feature and
 * that one extension the same thing — a second implementation was
 * unpublishable and removing the first broke the app. Now an extension
 * declares the capability in `contributes.capabilities` and exports a function
 * of this shape; the app asks for the capability and never learns who served
 * it. Typing an implementation against this is optional but keeps the export
 * honest.
 */
export interface EmailSummarizationExports {
  /** Summarize a single email on demand */
  summarizeEmail: (email: EmailForSummary) => Promise<EmailSummaryResult>;
  /** Summarize a thread of emails */
  summarizeThread: (emails: EmailForSummary[]) => Promise<ThreadSummaryResult | null>;
}

/**
 * Email categorization result
 */
export interface EmailCategorizationResult {
  emailId: string;
  isImportant: boolean;
  isSpam: boolean;
  isReminder: boolean;
  isWaitingReply: boolean;
  isNeedsResponse: boolean;
  isMeetingRelated: boolean;
  isInvoiceBilling: boolean;
  confidence: number;
  reasoning: string;
}

/**
 * The signature behind the `email.categorize` capability. See
 * `EmailSummarizationExports` for why these are named by capability and not by
 * extension.
 */
export interface AICategorizationExports {
  /** Categorize multiple emails in a single batch */
  categorizeEmails: (
    emails: EmailRecord[],
    userEmail: string
  ) => Promise<EmailCategorizationResult[]>;
}
