import type { SendFollowUpRequest } from '@sarvinbox/core';
import { Bell, BellDot, ChevronDown, Loader2, Lock, MailCheck, Paperclip, PenLine, Send, Trash2, Wand2 } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';

import { MOD_KEY } from '../config/keyboard-shortcuts';
import { useClickAway } from '../hooks/useClickAway';
import { useEscapeToClose } from '../hooks/useEscapeToClose';
import type { PgpComposeControls } from '../hooks/usePgpCompose';
import { useSendLaterDraft } from '../hooks/useSendLaterDrafts';
import { describeFollowUp } from '../utils/follow-up-presets';
import { encryptToggleText, signToggleText } from '../utils/pgp-compose';
import type { SendProblem } from '../utils/send-check';

import { FollowUpDropdown } from './FollowUpDropdown';
import { SendLaterDropdown } from './SendLaterDropdown';
import { IconButton, Tooltip } from './Tooltip';

export interface ComposeToolbarProps {
    sending: boolean;
    /** Original forward files are still loading, or need a retry. */
    sendBlocked?: boolean;
    hasAIProvider: boolean;
    plainBody: string;
    /** Why the message cannot be sent as it is (send-check.ts); null when it can. */
    sendProblem: SendProblem | null;
    /** Send was asked for all the same: the reason is shown over the buttons. */
    showSendProblem?: boolean;
    onSend: () => void;
    /** Schedule the message instead of sending it now; UTC epoch SECONDS.
     *  Omitted (inline reply/forward) hides the Send-later affordance. */
    onSendLater?: (sendAt: number) => void;
    onAttach: () => void;
    onPolish: () => void;
    onDiscard: () => void;
    /** True while a discard is being processed (IMAP delete in flight) — shows a
     *  spinner on the bin and blocks repeat clicks. */
    discarding?: boolean;
    isInline?: boolean;
    /** Read-receipt (MDN) toggle. Only rendered when a handler is provided. */
    readReceipt?: boolean;
    onToggleReadReceipt?: () => void;
    /** "Remind me if nobody replies". Only rendered when a handler is provided. */
    followUp?: SendFollowUpRequest | null;
    onFollowUpChange?: (value: SendFollowUpRequest | null) => void;
    /** OpenPGP encrypt/sign toggles. Rendered only when the sender has a key of their own. */
    pgp?: PgpComposeControls;
}

export function ComposeToolbar({
    sending,
    sendBlocked = false,
    hasAIProvider,
    plainBody,
    sendProblem,
    showSendProblem = false,
    onSend,
    onSendLater,
    onAttach,
    onPolish,
    onDiscard,
    discarding = false,
    isInline = false,
    readReceipt = false,
    onToggleReadReceipt,
    followUp = null,
    onFollowUpChange,
    pgp,
}: ComposeToolbarProps) {
    const [showSendLater, setShowSendLater] = useState(false);
    // Held HERE, not in the menu: the menu unmounts on a click outside, and a
    // half-entered delivery time must survive that. One store per toolbar, so
    // two open composers can hold two different times without meeting.
    const { draft: sendLaterDraft, update: updateSendLaterDraft } = useSendLaterDraft();
    const sendLaterRef = useRef<HTMLDivElement>(null);
    const closeSendLater = useCallback(() => setShowSendLater(false), []);

    // Click-away, so the menu can't be left open behind the composer.
    useClickAway(sendLaterRef, showSendLater, closeSendLater);
    // Escape closes the menu, not the message behind it.
    useEscapeToClose(showSendLater, closeSendLater);

    const [showFollowUp, setShowFollowUp] = useState(false);
    // Its own draft, so a half-typed reminder date never shows up as a delivery time.
    const { draft: followUpDraft, update: updateFollowUpDraft } = useSendLaterDraft();
    const followUpRef = useRef<HTMLDivElement>(null);
    const closeFollowUp = useCallback(() => setShowFollowUp(false), []);
    useClickAway(followUpRef, showFollowUp, closeFollowUp);
    useEscapeToClose(showFollowUp, closeFollowUp);
    const followUpSummary = describeFollowUp(followUp);

    // Off, and the tooltip says why. With a wrong address Send stays on: pressed, it says which.
    const offReason = sendProblem && !sendProblem.wrong ? sendProblem.text : null;
    const sendDisabled = sending || sendBlocked || offReason !== null;
    // The line over the buttons says what is wrong: a tooltip would lie on its first words.
    const problemShown = showSendProblem && sendProblem !== null;

    return (
        <div className={`flex-shrink-0 border-t border-border ${isInline ? 'bg-muted/30' : 'bg-muted/50'}`}>
        {problemShown && (
            <p role="alert" className="px-3 pt-2 text-xs text-red-600 dark:text-red-400 break-words">{sendProblem.text}</p>
        )}
        <div className="flex items-center justify-between px-3 py-2">
            <div className="flex items-center gap-2">
                <div className="flex items-stretch" ref={sendLaterRef}>
                    {/* A button that is off gets no pointer: the tooltip around it does, and says the reason. */}
                    <Tooltip content={offReason ?? 'Send'} shortcut={offReason ? undefined : `${MOD_KEY}+Enter`} position="top" hidden={problemShown}>
                        <button
                            type="button"
                            onClick={onSend}
                            disabled={sendDisabled}
                            className={`disabled:pointer-events-none flex items-center gap-2 px-4 py-1.5 bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium ${onSendLater ? 'rounded-l-md' : 'rounded-md'}`}
                        >
                            <Send className="h-4 w-4" />
                            {sending ? 'Sending...' : 'Send'}
                        </button>
                    </Tooltip>

                    {onSendLater && (
                        <div className="relative flex">
                            {/* Icon-only control: tooltip + aria-label, 40ms so it reads as instant. */}
                            <Tooltip content={offReason ?? 'Send later'} position="top" delayMs={40} hidden={showSendLater || problemShown}>
                                <button
                                    onClick={() => setShowSendLater((open) => !open)}
                                    disabled={sendDisabled}
                                    aria-label="Send later"
                                    aria-expanded={showSendLater}
                                    className="disabled:pointer-events-none flex items-center px-1.5 rounded-r-md bg-primary text-primary-foreground hover:bg-primary/90 border-l border-primary-foreground/20 disabled:opacity-50 disabled:cursor-not-allowed"
                                >
                                    <ChevronDown className="h-4 w-4" />
                                </button>
                            </Tooltip>
                            {showSendLater && (
                                <SendLaterDropdown
                                    onPick={onSendLater}
                                    onClose={closeSendLater}
                                    draft={sendLaterDraft}
                                    onDraftChange={updateSendLaterDraft}
                                />
                            )}
                        </div>
                    )}
                </div>

                {onFollowUpChange && (
                    <div className="relative flex" ref={followUpRef}>
                        {/* Icon-only control: tooltip + aria-label, 40ms so it reads as instant. */}
                        <Tooltip content={followUpSummary ?? 'Remind me if no reply'} position="top" delayMs={40} hidden={showFollowUp}>
                            <button
                                onClick={() => setShowFollowUp((open) => !open)}
                                aria-label={followUpSummary ?? 'Remind me if no reply'}
                                aria-expanded={showFollowUp}
                                aria-pressed={!!followUp}
                                className={`p-1.5 rounded-md transition-colors ${followUp ? 'bg-primary/15 text-primary' : 'hover:bg-accent text-muted-foreground'}`}
                            >
                                {followUp ? <BellDot className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
                            </button>
                        </Tooltip>
                        {showFollowUp && (
                            <FollowUpDropdown
                                value={followUp}
                                onChange={onFollowUpChange}
                                onClose={closeFollowUp}
                                draft={followUpDraft}
                                onDraftChange={updateFollowUpDraft}
                            />
                        )}
                    </div>
                )}

                {pgp?.state.available && <PgpToggles pgp={pgp} />}

                {hasAIProvider && (
                    <Tooltip content="Polish with AI" position="top" delayMs={40}>
                        <button
                            type="button"
                            aria-label="Polish with AI"
                            onClick={onPolish}
                            disabled={!plainBody.trim()}
                            className="p-1.5 hover:bg-accent rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed group relative"
                        >
                            <Wand2 className="h-4 w-4 text-primary" />
                            <div className="absolute inset-0 bg-primary/20 blur-md rounded-full opacity-0 group-hover:opacity-100 transition-opacity" />
                        </button>
                    </Tooltip>
                )}
            </div>

            <div className="flex items-center gap-2">
                {onToggleReadReceipt && (
                    <IconButton
                        tooltip={readReceipt ? 'Read receipt requested' : 'Request read receipt'}
                        // Not another bell: the reminder beside Send has that.
                        icon={<MailCheck className="h-4 w-4" />}
                        pressed={readReceipt}
                        size="sm"
                        variant="bare"
                        className={toggleClass(readReceipt)}
                        onClick={onToggleReadReceipt}
                    />
                )}

                <IconButton
                    tooltip="Attach files"
                    icon={<Paperclip className="h-4 w-4 text-muted-foreground" />}
                    size="sm"
                    onClick={onAttach}
                />

                <IconButton
                    tooltip={discarding ? 'Discarding…' : 'Discard message'}
                    icon={discarding
                        ? <Loader2 className="h-4 w-4 text-destructive animate-spin" />
                        : <Trash2 className="h-4 w-4 text-muted-foreground group-hover:text-destructive transition-colors" />}
                    disabled={discarding}
                    size="sm"
                    variant="bare"
                    className="hover:bg-destructive/10 rounded-md transition-colors group disabled:cursor-not-allowed"
                    onClick={onDiscard}
                />
            </div>
        </div>
        </div>
    );
}

const toggleClass = (on: boolean, warn = false) =>
    `p-1.5 rounded-md transition-colors ${
        warn ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400' : on ? 'bg-primary/15 text-primary' : 'hover:bg-accent text-muted-foreground'
    }`;

/** The lock and the signature pen. Amber when encryption is on but someone has no key — that send will be refused. */
function PgpToggles({ pgp }: { pgp: PgpComposeControls }) {
    const { state, toggleEncrypt, toggleSign } = pgp;
    const encryptText = encryptToggleText(state);
    const signText = signToggleText(state);
    return (
        <>
            {/* Icon-only controls: tooltip + aria-label, 40ms so it reads as instant. */}
            <Tooltip content={encryptText} position="top" delayMs={40}>
                <button
                    type="button"
                    onClick={toggleEncrypt}
                    aria-label={encryptText}
                    aria-pressed={state.encrypt}
                    data-pgp-toggle="encrypt"
                    className={toggleClass(state.encrypt, state.encrypt && state.missing.length > 0)}
                >
                    <Lock className="h-4 w-4" />
                </button>
            </Tooltip>
            <Tooltip content={signText} position="top" delayMs={40}>
                <button
                    type="button"
                    onClick={toggleSign}
                    aria-label={signText}
                    aria-pressed={state.sign}
                    data-pgp-toggle="sign"
                    className={toggleClass(state.sign)}
                >
                    <PenLine className="h-4 w-4" />
                </button>
            </Tooltip>
        </>
    );
}
