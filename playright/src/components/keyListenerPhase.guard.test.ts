import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Live-input latency guard. InputManager attacks notes from a window
 * capture-phase keydown listener. PianoKeyboard's highlight listeners
 * flushSync a keyboard render, so they must stay in the bubble phase: a
 * capture listener runs in registration order, and PianoKeyboard registers
 * before App's InputManager, which put that render in front of every attack.
 */

const source = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'PianoKeyboard.tsx'),
  'utf8',
);

describe('PianoKeyboard key listener phase', () => {
  it('registers no key listener in the capture phase', () => {
    const keyListeners = source.match(/window\.addEventListener\('key(?:down|up)',[^)]*\)/g) ?? [];

    expect(keyListeners.length).toBeGreaterThan(0);
    for (const call of keyListeners) {
      expect(call).toContain('KEY_HIGHLIGHT_LISTENER_PHASE');
      expect(call).not.toMatch(/capture:\s*true/);
    }
    expect(source).toMatch(/const KEY_HIGHLIGHT_LISTENER_PHASE = \{ capture: false \} as const;/);
  });
});
