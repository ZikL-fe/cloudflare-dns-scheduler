// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { createElement as h } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Modal } from '../src/web/components/ui';

function EditorHarness({ tick, busy = false, closed = false }: { tick: number; busy?: boolean; closed?: boolean }) {
  // Deliberately pass fresh inline callbacks on every parent render, exactly like the real editor pages.
  return h(
    Modal,
    {
      title: `编辑解析目标 ${tick}`,
      onClose: () => undefined,
      busy,
    },
    h(
      'div',
      null,
      h('input', { id: 'first-field', defaultValue: 'first', 'data-autofocus': 'true' }),
      h('input', { id: 'dns-value', defaultValue: '203.0.113.10' }),
      h('input', { id: 'note', defaultValue: '' }),
      h('button', { type: 'button', disabled: closed }, '辅助按钮'),
    ),
  );
}

describe('Modal focus stability across parent rerenders', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('keeps focus on a non-first input when the parent rerenders every second', () => {
    vi.useFakeTimers();
    const view = render(h(EditorHarness, { tick: 0 }));
    act(() => { vi.advanceTimersByTime(100); });
    const first = document.getElementById('first-field') as HTMLInputElement;
    const dns = document.getElementById('dns-value') as HTMLInputElement;
    expect(document.activeElement).toBe(first);

    // User moves into another field and starts editing.
    dns.focus();
    fireEvent.change(dns, { target: { value: '203.0.113.99' } });
    expect(document.activeElement).toBe(dns);
    expect(dns.value).toBe('203.0.113.99');

    // Simulate App/TargetsPage clocks and status polling re-rendering the parent with new inline callbacks.
    for (let tick = 1; tick <= 4; tick++) {
      act(() => { vi.advanceTimersByTime(1000); });
      view.rerender(h(EditorHarness, { tick }));
      act(() => { vi.advanceTimersByTime(100); });
      expect(document.activeElement).toBe(dns);
    }
    expect(dns.value).toBe('203.0.113.99');
  });

  it('does not jump focus when busy toggles while a request is running', () => {
    vi.useFakeTimers();
    const view = render(h(EditorHarness, { tick: 1 }));
    act(() => { vi.advanceTimersByTime(100); });
    const dns = document.getElementById('dns-value') as HTMLInputElement;
    dns.focus();
    view.rerender(h(EditorHarness, { tick: 2, busy: true }));
    act(() => { vi.advanceTimersByTime(100); });
    expect(document.activeElement).toBe(dns);
    view.rerender(h(EditorHarness, { tick: 3, busy: false }));
    act(() => { vi.advanceTimersByTime(100); });
    expect(document.activeElement).toBe(dns);
  });

  it('still focuses the autofocus target once on mount and restores focus on unmount', () => {
    vi.useFakeTimers();
    const trigger = document.createElement('button');
    trigger.textContent = 'open dialog';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    const { unmount } = render(h(EditorHarness, { tick: 0 }));
    act(() => { vi.advanceTimersByTime(100); });
    expect(document.activeElement).toBe(document.getElementById('first-field'));
    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
