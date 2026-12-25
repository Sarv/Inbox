import { useSyncExternalStore } from 'react';

import { AI_ASSIST_CHANGED_EVENT, isAIAssistEnabled } from '../services/agent-settings';

function subscribe(onChange: () => void): () => void {
  window.addEventListener(AI_ASSIST_CHANGED_EVENT, onChange);
  return () => window.removeEventListener(AI_ASSIST_CHANGED_EVENT, onChange);
}

/** Whether AI Assist is on, following every change made on another screen. */
export const useAIAssistEnabled = (): boolean => useSyncExternalStore(subscribe, isAIAssistEnabled);
