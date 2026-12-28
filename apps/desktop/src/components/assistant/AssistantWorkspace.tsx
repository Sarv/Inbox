import { Bot, GripHorizontal, Loader2, Maximize2, PanelRight, PictureInPicture2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { Tooltip } from '../Tooltip';

import type { AssistantReveal, InboxAssistantViewState } from './InboxAssistant';

type Layout = 'pip' | 'split';
type Rect = { x: number; y: number; width: number; height: number };
const PREFERENCE = 'sarvinbox-assistant-workspace';
const initialState: InboxAssistantViewState = { chatId: null, title: 'Inbox Agent', requestId: null, running: false, status: 'Ready' };
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
function bounds(rect: Rect): Rect {
  const size = viewport();
  const width = Math.min(Math.max(360, rect.width), Math.max(1, size.width - 24));
  const height = Math.min(Math.max(340, rect.height), Math.max(1, size.height - 24));
  return { width, height, x: Math.max(12, Math.min(rect.x, size.width - width - 12)), y: Math.max(12, Math.min(rect.y, size.height - height - 12)) };
}
/** `start` with its lower left corner moved by x/y. Its right edge stays where it is. */
function resizedFromLeft(start: Rect, x: number, y: number): Rect {
  const right = start.x + start.width;
  const width = Math.max(360, Math.min(right - 12, start.width - x));
  return bounds({ x: right - width, y: start.y, width, height: start.height + y });
}
function savedLayout(): Layout {
  try { return localStorage.getItem(PREFERENCE) === 'split' ? 'split' : 'pip'; } catch { return 'pip'; }
}

export interface AssistantWorkspaceProps {
  section: string;
  onOpenInbox(): void;
  onOpenAssistant(): void;
  onFocusChange?(focused: boolean): void;
  renderAssistant(options: { compact: boolean; visible: boolean; reveal: AssistantReveal | null; onStateChange(state: InboxAssistantViewState): void }): ReactNode;
  children: ReactNode;
}

/**
 * Keep one chat tree alive; changing its presentation never cancels its request.
 *
 * The panel over Mail opens by itself while the agent works or asks something, and from
 * then on it is the user's: it stays until they close it. Hiding it when the work ended
 * took the answer (and Undo) away unseen, and whoever was typing the next question typed
 * on into Mail, where single letters archive, delete and star.
 */
export function AssistantWorkspace({ section, onOpenInbox, onOpenAssistant, onFocusChange, renderAssistant, children }: AssistantWorkspaceProps) {
  const [layout, setLayout] = useState<Layout>(savedLayout);
  const [started, setStarted] = useState(() => section === 'assistant' || savedLayout() === 'split');
  const [awayOpen, setAwayOpen] = useState(() => savedLayout() === 'split');
  const [manuallyOpened, setManuallyOpened] = useState(() => savedLayout() === 'split');
  const [dismissed, setDismissed] = useState(false);
  /** Work that ended while no panel showed it: the conversation, and how it ended. */
  const [unseen, setUnseen] = useState<{ chatId: string | null; title: string; ended: string } | null>(null);
  /** What the line at the foot of the window led to last, or the panel when it opened by itself. */
  const [reveal, setReveal] = useState<AssistantReveal | null>(null);
  const leadTo = useCallback((chatId: string | null, cardId: string | null) => setReveal(current => ({ turn: (current?.turn ?? 0) + 1, chatId, cardId })), []);
  /** Put away by the user: the line about the work that runs now, and about these cards. */
  const [quietRun, setQuietRun] = useState(false);
  const [quietCards, setQuietCards] = useState<ReadonlySet<string>>(new Set());
  const [state, setState] = useState(initialState);
  const [size, setSize] = useState(viewport);
  const [rect, setRect] = useState(() => bounds({ x: window.innerWidth - 520, y: window.innerHeight - 620, width: 500, height: 580 }));
  const [splitWidth, setSplitWidth] = useState(480);
  const [dragging, setDragging] = useState(false);
  const gesture = useRef<{ kind: 'move' | 'resize' | 'split'; x: number; y: number; rect: Rect; width: number } | null>(null);
  const ranBefore = useRef(false);
  /** The cards the user had in front of them: closing the panel means "not now" for each of these. */
  const seenCards = useRef(new Set<string>());
  /** The cards that waited when the agent had first read its chats; null until then. They open nothing. */
  const oldCards = useRef<Set<string> | null>(null);
  const focusListener = useRef(onFocusChange);
  useEffect(() => { focusListener.current = onFocusChange; }, [onFocusChange]);
  const modeRef = useRef('hidden');
  const report = useCallback((next: InboxAssistantViewState) => {
    setState(previous => Object.keys(next).every(key => previous[key as keyof InboxAssistantViewState] === next[key as keyof InboxAssistantViewState]) ? previous : next);
  }, []);
  const splitMax = Math.max(360, Math.min(800, size.width * 0.56));
  // Until its chats are read, a card that waits cannot be told from a new one.
  const needsAttention = !!state.attentionId && state.loaded !== false;
  const active = state.running || needsAttention;
  const cards = useMemo(() => [state.attentionId ?? '', ...(state.waiting ?? '').split(' ')].filter(Boolean), [state.attentionId, state.waiting]);
  const mode = section === 'assistant' ? 'full' : !started || !awayOpen || dismissed ? 'hidden' : layout === 'split' && size.width >= 1000 ? 'split' : 'pip';

  useEffect(() => {
    if (state.loaded && !oldCards.current) {
      oldCards.current = new Set(cards);
      for (const id of cards) seenCards.current.add(id);
    }
    // A closed panel opens again for new work and for a new card, not when work ends
    // and a card that has waited all the time is the next thing to report.
    const news = state.running ? !ranBefore.current : needsAttention && cards.some(id => !seenCards.current.has(id));
    // A panel that opened by itself has done its part once the full chat is on screen. One
    // the user closed stays closed after a look at it, unless something new came up there.
    if (section === 'assistant') { setStarted(true); if (news) setDismissed(false); if (!manuallyOpened) setAwayOpen(false); }
    else {
      const wanted = state.running || cards.some(id => !oldCards.current?.has(id));
      if (active && ((wanted && !dismissed && !awayOpen) || news)) {
        setStarted(true); setAwayOpen(true); setDismissed(false);
        // It opened for this chat, whatever was on screen in it last.
        if (mode === 'hidden') leadTo(state.chatId, state.running ? null : state.attentionId ?? null);
      }
    }
    ranBefore.current = state.running;
    if (mode !== 'hidden') for (const id of cards) seenCards.current.add(id);
  }, [section, active, state.running, state.loaded, state.chatId, state.attentionId, needsAttention, cards, mode, dismissed, awayOpen, manuallyOpened, leadTo]);
  // Work that ended behind a closed panel leaves a note until the chat is opened or starts again.
  const ranLast = useRef<{ chatId: string | null; title: string } | null>(null);
  useEffect(() => {
    if (mode !== 'hidden' || state.running) setUnseen(null);
    else if (ranLast.current) setUnseen({ ...ranLast.current, ended: state.ended ?? 'Finished' });
    ranLast.current = state.running ? { chatId: state.chatId, title: state.title } : null;
  }, [mode, state.running, state.chatId, state.title, state.ended]);
  useEffect(() => { setQuietRun(false); }, [state.running]);
  useEffect(() => {
    modeRef.current = mode;
    if (mode === 'hidden') focusListener.current?.(false);
  }, [mode]);
  // Mail's single-key shortcuts (d = Trash, e = Archive) are armed whenever the
  // chat is NOT the surface in use, so "in use" follows the last place the user
  // clicked or focused, never a blur. A chat control that is disabled or
  // unmounted while focused drops focus to <body> with no relatedTarget; read
  // as "left the chat", the next words of a follow-up ran as mail shortcuts.
  useEffect(() => {
    const inChat = (target: EventTarget | null) => target instanceof Element
      && !!target.closest('[data-assistant-workspace],[data-assistant-separator]')
      // In the full view the cited email is a mail surface with its own shortcuts.
      && !(modeRef.current === 'full' && target.closest('[data-assistant-source]'));
    const track = (event: Event) => focusListener.current?.(inChat(event.target));
    // A click inside an email frame never reaches this document; the frame
    // taking focus is the only signal that the user moved to the mail pane.
    const frame = () => { const active = document.activeElement; if (active instanceof HTMLIFrameElement && !inChat(active)) focusListener.current?.(false); };
    document.addEventListener('pointerdown', track, true);
    document.addEventListener('focusin', track, true);
    window.addEventListener('blur', frame);
    return () => {
      document.removeEventListener('pointerdown', track, true);
      document.removeEventListener('focusin', track, true);
      window.removeEventListener('blur', frame);
    };
  }, []);
  useEffect(() => {
    const resize = () => { setSize(viewport()); setRect(current => bounds(current)); };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => {
    if (!dragging) return;
    const move = (event: PointerEvent) => {
      const start = gesture.current;
      if (!start) return;
      const x = event.clientX - start.x; const y = event.clientY - start.y;
      if (start.kind === 'split') setSplitWidth(Math.max(360, Math.min(splitMax, start.width - x)));
      else setRect(start.kind === 'move' ? bounds({ ...start.rect, x: start.rect.x + x, y: start.rect.y + y }) : resizedFromLeft(start.rect, x, y));
    };
    const finish = () => { gesture.current = null; setDragging(false); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', finish); window.addEventListener('pointercancel', finish);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', finish); window.removeEventListener('pointercancel', finish); };
  }, [dragging, splitMax]);

  function startGesture(event: ReactPointerEvent<HTMLElement>, kind: 'move' | 'resize' | 'split') {
    if (event.button !== 0 || (kind === 'move' && (event.target as HTMLElement).closest('button, input, select, a'))) return;
    event.preventDefault();
    if (kind !== 'move') event.currentTarget.focus();
    gesture.current = { kind, x: event.clientX, y: event.clientY, rect, width: splitWidth };
    setDragging(true);
  }
  function choose(next: Layout) {
    setStarted(true); setLayout(next); setAwayOpen(true); setManuallyOpened(true); setDismissed(false);
    try { localStorage.setItem(PREFERENCE, next); } catch { /* Layout remains available for this session. */ }
    if (section === 'assistant' || next === 'split') onOpenInbox();
  }
  function hide() {
    setDismissed(true); setManuallyOpened(false); focusListener.current?.(false);
    if (section === 'assistant') onOpenInbox();
  }
  const note = mode !== 'hidden' || !started ? null : state.running ? (quietRun ? null : 'run') : unseen ? 'answer' : needsAttention && cards.some(id => !quietCards.has(id)) ? 'card' : null;
  function showNoted() {
    leadTo(unseen ? unseen.chatId : state.chatId, note === 'card' ? state.attentionId ?? null : null);
    setAwayOpen(true); setManuallyOpened(true); setDismissed(false);
  }
  function putNoteAway() {
    if (note === 'run') setQuietRun(true);
    else if (note === 'answer') setUnseen(null);
    else setQuietCards(new Set(cards));
  }
  const button = 'flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary';
  return <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-assistant-layout={mode}>
   <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
    <div hidden={mode === 'full'} style={mode === 'full' ? { display: 'none' } : undefined} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">{children}</div>
    {mode === 'split' && <div role="separator" aria-label="Resize Inbox and AI panels" aria-orientation="vertical" aria-valuemin={360} aria-valuemax={Math.round(splitMax)} aria-valuenow={Math.round(Math.min(splitWidth, splitMax))} tabIndex={0} data-assistant-separator="true"
      onPointerDown={event => startGesture(event, 'split')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation(); setSplitWidth(current => event.key === 'Home' ? 360 : event.key === 'End' ? splitMax : Math.max(360, Math.min(splitMax, current + (event.key === 'ArrowLeft' ? 24 : -24))));
      }} className="group relative z-10 w-1.5 shrink-0 cursor-col-resize touch-none bg-border/60 transition-colors hover:bg-primary/20 focus:bg-primary/20 focus:outline-none"><span aria-hidden="true" className="absolute left-1/2 top-1/2 h-8 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground/30 group-hover:bg-primary/60" /></div>}
    <aside data-assistant-workspace="true" aria-label={mode === 'pip' ? 'Floating Inbox Agent' : 'Inbox Agent workspace'} aria-hidden={mode === 'hidden'} inert={mode === 'hidden'}
      style={mode === 'hidden' ? { display: 'none' } : mode === 'pip' ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height }
        : mode === 'split' ? { width: Math.min(splitWidth, splitMax) } : undefined}
      className={`assistant-theme flex min-h-0 min-w-0 flex-col overflow-hidden bg-background ${mode === 'pip' ? 'fixed z-30 rounded-2xl border border-border shadow-[0_8px_40px_-8px_rgba(0,0,0,0.25)]' : mode === 'split' ? 'relative shrink-0' : 'relative flex-1'}`}>
      <div onPointerDown={mode === 'pip' ? event => startGesture(event, 'move') : undefined} className={`assistant-chrome flex h-12 shrink-0 items-center gap-1 border-b border-border/70 bg-muted/20 px-3 ${mode === 'pip' ? 'cursor-move select-none touch-none' : ''}`}>
        {mode === 'pip' && <GripHorizontal aria-hidden="true" className="mr-1 h-4 w-4 shrink-0 text-muted-foreground/60" />}
        <span className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Bot aria-hidden="true" className="h-4 w-4" /></span>
        <p className="min-w-0 flex-1 truncate text-xs font-semibold">Inbox Agent</p>
        {state.running && <span title={state.status} className="mr-1 flex shrink-0 items-center gap-1.5 rounded-full bg-primary/5 px-2 py-1 text-[11px] text-primary"><Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" /><span>Working</span></span>}
        {mode !== 'split' && <button type="button" className={button} onClick={() => choose('split')} aria-label="Inbox + AI split view" title="Keep Inbox and AI side by side"><PanelRight className="h-4 w-4" />{mode === 'full' && <span>Inbox + AI</span>}</button>}
        {mode !== 'pip' && <button type="button" className={button} onClick={() => choose('pip')} aria-label="Float AI chat" title="Show chat in a floating picture-in-picture view"><PictureInPicture2 className="h-4 w-4" /></button>}
        {mode !== 'full' && <button type="button" className={button} onClick={onOpenAssistant} aria-label="Open full AI chat" title="Open full chat"><Maximize2 className="h-4 w-4" /></button>}
        <button type="button" className={button} onClick={hide} aria-label="Hide AI view" title="Close view; the agent keeps working"><X className="h-4 w-4" /></button>
      </div>
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">{started || section === 'assistant' ? renderAssistant({ compact: mode !== 'full', visible: mode !== 'hidden', reveal, onStateChange: report }) : null}</div>
      {mode === 'pip' && <button type="button" aria-label="Resize floating chat" title="Drag to resize, or use arrow keys" onPointerDown={event => startGesture(event, 'resize')} onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation(); setRect(current => resizedFromLeft(current, event.key === 'ArrowRight' ? 24 : event.key === 'ArrowLeft' ? -24 : 0, event.key === 'ArrowDown' ? 24 : event.key === 'ArrowUp' ? -24 : 0));
        // Lower left: the lower right corner holds the action mode, and there the window's own edge is in the way.
      }} className="absolute bottom-0 left-0 h-5 w-5 cursor-nesw-resize touch-none rounded-tr-lg border-r border-t border-border bg-muted/80 text-muted-foreground focus:outline focus:outline-2 focus:outline-primary"><span aria-hidden="true">⌞</span></button>}
    </aside>
   </div>
    {/* A line of its own: lying over the mail, it covered the last rows, Forward in an open mail or the Save of a form.
        To the right, clear of the Undo cards. */}
    {note && <div className="assistant-theme assistant-launcher flex shrink-0 items-center justify-end gap-1 border-t border-border bg-background px-3 py-1">
      <button type="button" onClick={showNoted} aria-label={note === 'run' ? 'Show running AI chat' : note === 'answer' ? 'Show AI answer' : 'Show AI approval'} className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-xs hover:bg-accent">
        {note === 'run' ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" /> : <Bot className="h-4 w-4 shrink-0 text-primary" />}
        <span className="min-w-0 truncate font-medium">{unseen?.title ?? state.title}</span><span className="max-w-[50%] shrink-0 truncate text-muted-foreground">{note === 'run' ? state.status : note === 'answer' ? unseen!.ended : 'Awaiting your approval'}</span>
      </button>
      <Tooltip content="Put away" delayMs={40}><button type="button" onClick={putNoteAway} aria-label="Put this line away" className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"><X className="h-3.5 w-3.5" /></button></Tooltip>
    </div>}
  </div>;
}
