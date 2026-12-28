import { describe, expect, it } from 'vitest';

import { receivingStatus, sendingStatus, STATUS_CARD, STATUS_TEXT } from '../../../../../src/components/settings/account-status';

/**
 * What an account's page says about receiving and sending. What breaks if this
 * file goes red: a green "Connected" for an account that cannot send or whose
 * mail has stopped.
 */
const receiving = { active: true, opening: false, connected: true, connectionStatus: 'connected', syncTrouble: false, refusal: null };
const sending = { active: true, opening: false, checking: false, connected: false, error: null };

describe('receivingStatus', () => {
  it('is good only while connected and in step', () => {
    expect(receivingStatus(receiving)).toEqual({ label: 'Connected', tone: 'good' });
    // Breaks: connected, but new mail has not come for a while, and it looks fine.
    expect(receivingStatus({ ...receiving, syncTrouble: true }).tone).toBe('busy');
    expect(receivingStatus({ ...receiving, connected: false, connectionStatus: 'connecting' }).tone).toBe('busy');
    expect(receivingStatus({ ...receiving, connected: false, connectionStatus: 'reconnecting' }).tone).toBe('busy');
  });

  // THE fault (LT-043). Breaks: a green "Connected" on the account's page, without a
  // Reconnect button, while the bar below says "Reconnecting…".
  it('is what the status bar says from the moment a connection dropped', () => {
    expect(receivingStatus({ ...receiving, connectionStatus: 'reconnecting' })).toEqual({ label: 'Reconnecting…', tone: 'busy' });
    expect(receivingStatus({ ...receiving, connectionStatus: 'waiting' })).toEqual({ label: 'Waiting for the network', tone: 'busy' });
    expect(receivingStatus({ ...receiving, connectionStatus: 'disconnected' })).toEqual({ label: 'Disconnected', tone: 'bad' });
  });

  // Breaks: "Connecting…" for ever, for an account that nobody is connecting.
  it('says so when there is no connection, also if the last word was "connected"', () => {
    for (const connectionStatus of ['disconnected', 'connected']) {
      const status = receivingStatus({ ...receiving, connected: false, connectionStatus });
      expect(status.tone).toBe('bad');
      expect(status.label).not.toMatch(/^(?:Connected|Connecting)/);
    }
  });

  // Breaks: "Connected" for an account whose sign-in ended.
  it('puts a refused sign-in above everything else', () => {
    expect(receivingStatus({ ...receiving, active: false, refusal: 'Sign-in required' })).toEqual({ label: 'Sign-in required', tone: 'bad' });
  });
});

describe('sendingStatus', () => {
  // Breaks: green before anyone asked the outgoing server, which was the bug.
  it('is good only after the outgoing server accepted the account', () => {
    expect(sendingStatus(sending)).toEqual({ label: 'Not checked yet', tone: 'unknown' });
    expect(sendingStatus({ ...sending, connected: true })).toEqual({ label: 'Connected', tone: 'good' });
    expect(sendingStatus({ ...sending, error: 'Refused.' })).toEqual({ label: 'Cannot send', tone: 'bad' });
    expect(sendingStatus({ ...sending, checking: true, error: 'Refused.' })).toEqual({ label: 'Checking…', tone: 'busy' });
  });
});

describe('an account that is not the open one', () => {
  // Breaks: the page shows the state of the account that was open before.
  it('says that it is opening, or that it could not be opened', () => {
    for (const status of [receivingStatus({ ...receiving, active: false, opening: true }), sendingStatus({ ...sending, active: false, opening: true, connected: true })]) {
      expect(status).toEqual({ label: 'Opening…', tone: 'unknown' });
    }
    for (const status of [receivingStatus({ ...receiving, active: false }), sendingStatus({ ...sending, active: false, connected: true })]) {
      expect(status).toEqual({ label: 'This account could not be opened', tone: 'bad' });
    }
  });
});

// Breaks: green on a card whose words say that something is wrong.
it('uses green for "good" only', () => {
  for (const tone of ['busy', 'bad', 'unknown'] as const) {
    expect(`${STATUS_TEXT[tone]} ${Object.values(STATUS_CARD[tone]).join(' ')}`).not.toContain('green');
  }
  expect(STATUS_TEXT.good).toContain('green');
});
