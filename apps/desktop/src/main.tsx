// Logging FIRST: set the renderer log level + install the app.log forwarder
// before any other module has a chance to log, so nothing is missed.
import './bootstrap/renderer-logging';

// MUST be early: restore durable app settings from the core DB into localStorage
// (and install the write-mirror) BEFORE the store/App and any synchronous
// settings reader loads. See the module header for why.
import './bootstrap/app-settings-sync';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import App from './App';
import { initAppearance } from './appearance';
import { AttachmentTransferProvider } from './components/attachment-viewer/AttachmentTransferProvider';
import { SentryErrorBoundary } from './components/SentryErrorBoundary';
import { initSentryRenderer } from './sentry';
import { useEmailStore } from './store/email-store';
import { installBoundedParser } from './utils/bounded-html';
import { setSystemClock } from './utils/clock';
import { installFrameKeyForwarding } from './utils/frame-key-forwarding';
import './index.css';
// The chat view's own stylesheet, then the bridge that repoints its `--sec-*`
// tokens at this app's theme. Order matters: the bridge must win over the
// library's defaults, and both must come after index.css so `--primary` and
// friends are already declared for it to reference.
import '@sarv-in/email-chat-view/style.css';
import './styles/chat-view-theme.css';

// Initialize crash/error reporting before rendering anything.
initSentryRenderer();

// 12 or 24 hours, as this computer writes the time. Before the first render, which is full of times.
setSystemClock(window.electronAPI?.clock);

// Paint the saved theme/accent/font/density/zoom onto <html> BEFORE the first
// render, or the app shows one frame of the default light theme and then flips.
initAppearance();

// Keyboard shortcuts must survive a click inside a mail body's sandboxed frame
// (which takes keyboard focus away from this document). See the module header.
installFrameKeyForwarding();

// A mail with thousands of tags that nothing ends must not hold the window,
// whoever takes it apart. See the module header.
installBoundedParser();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SentryErrorBoundary>
      <AttachmentTransferProvider resolveAccountId={emailId => {
        const store = useEmailStore.getState();
        return store._accountIdFor(emailId) ?? store.activeAccountId ?? undefined;
      }}><App /></AttachmentTransferProvider>
    </SentryErrorBoundary>
  </StrictMode>
);
