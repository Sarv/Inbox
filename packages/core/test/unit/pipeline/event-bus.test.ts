import { describe, expect, it, vi } from 'vitest';

import { createEvent, createEventBus, getEventBus } from '../../../src/pipeline/event-bus';

// What breaks if this file fails: the last thousand mails stay in memory for as long
// as the app is open, or an extension stops hearing of new mail.

/** Whether `needle` can be reached from `value` through any property, list, map or set. */
function holds(value: unknown, needle: unknown, seen = new Set<unknown>()): boolean {
  if (value === needle) return true;
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  const inside = value instanceof Map ? [...value.keys(), ...value.values()]
    : value instanceof Set ? [...value] : Object.values(value);
  return inside.some((entry) => holds(entry, needle, seen));
}

describe('EventBus', () => {
  // Breaks: every synced mail, body included, is kept in memory after it was handled.
  it('keeps nothing of an event it passed on', async () => {
    const bus = createEventBus();
    const email = { id: 'm1', rawBody: 'a whole mail' };
    const heard = vi.fn();
    bus.on('email:synced', heard);
    bus.emit(createEvent.emailSynced(email, 'INBOX', true));
    await bus.emitAsync(createEvent.emailSynced(email, 'INBOX', true));
    expect(heard).toHaveBeenCalledTimes(2);
    expect(heard.mock.calls[0][0]).toMatchObject({ type: 'email:synced', email });
    expect(holds(bus, email)).toBe(false);
  });

  // Breaks: mail that arrives while the bus is paused is lost, or stays in memory after it.
  it('holds events only while it is paused, and passes them on after', () => {
    const bus = createEventBus();
    const email = { id: 'm1' };
    const heard = vi.fn();
    bus.onAll(heard);
    bus.pause();
    bus.emit(createEvent.emailSynced(email, 'INBOX', true));
    expect(heard).not.toHaveBeenCalled();
    expect(holds(bus, email)).toBe(true);
    bus.resume();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(holds(bus, email)).toBe(false);
  });

  // Breaks: one handler that fails keeps the others from hearing of new mail.
  it('goes on after a handler that fails, and stamps an event with no time', async () => {
    const bus = createEventBus();
    const heard = vi.fn();
    bus.on('email:body-ready', () => { throw new Error('sync'); });
    bus.on('email:body-ready', () => Promise.reject(new Error('async')));
    const stop = bus.on('email:body-ready', heard);
    bus.emit({ type: 'email:body-ready', emailId: 'm1' } as never);
    stop();
    bus.emit({ type: 'email:body-ready', emailId: 'm1' } as never);
    await Promise.resolve();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard.mock.calls[0][0].timestamp).toBeGreaterThan(0);
  });

  it('is one bus for the whole app', () => {
    expect(getEventBus()).toBe(getEventBus());
    expect(createEventBus()).not.toBe(getEventBus());
  });
});
