import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine } from './AudioEngine.ts';
import {
  keyboardBelongsToFocusedControl,
  markPointerFocusedForTests,
  resetFocusOriginForTests,
} from './focusedControlInput.ts';
import { InputManager } from './InputManager.ts';
import { practiceEngine } from './PracticeEngine.ts';
import { useEngineStore } from '../store/useEngineStore.ts';
import { DEFAULT_TWO_HAND_KEY_BINDINGS, cloneTwoHandKeyBindings } from './twoHandMapping.ts';

/** Minimal element double: the predicate only reads tagName, attributes, isContentEditable. */
function el(tagName: string, attrs: Record<string, string> = {}, isContentEditable = false) {
  return { tagName, isContentEditable, getAttribute: (name: string) => attrs[name] ?? null };
}

const on = (target: unknown) => keyboardBelongsToFocusedControl({ target } as unknown as KeyboardEvent);

describe('keyboardBelongsToFocusedControl', () => {
  beforeEach(() => resetFocusOriginForTests());

  it('gives value controls the keyboard however they were focused', () => {
    for (const target of [
      el('SELECT'),
      el('TEXTAREA'),
      el('INPUT'),
      el('INPUT', { type: 'range' }),
      el('INPUT', { type: 'search' }),
      el('DIV', {}, true),
      el('DIV', { role: 'slider' }),
      el('DIV', { role: 'combobox' }),
    ]) {
      markPointerFocusedForTests(target);
      expect(on(target)).toBe(true);
    }
  });

  it('gives a keyboard-focused button the keyboard, but not a mouse-clicked one', () => {
    const button = el('BUTTON');
    expect(on(button)).toBe(true);

    markPointerFocusedForTests(button);
    expect(on(button)).toBe(false);

    for (const target of [el('A', { href: '#' }), el('INPUT', { type: 'checkbox' }), el('DIV', { role: 'tab' })]) {
      expect(on(target)).toBe(true);
    }
  });

  it('leaves the piano the keyboard on the page body and non-interactive elements', () => {
    expect(on(el('BODY'))).toBe(false);
    expect(on(el('DIV', { tabindex: '0' }))).toBe(false);
    expect(on(el('A'))).toBe(false);
    expect(on(el('INPUT', { type: 'hidden' }))).toBe(false);
    expect(on(null)).toBe(false);
    expect(on(undefined)).toBe(false);
  });
});

type Listener = (event: FakeKeyEvent) => void;

class FakeKeyEvent {
  defaultPrevented = false;
  readonly repeat = false;
  readonly type: 'keydown' | 'keyup';
  readonly key: string;
  readonly code: string;
  readonly target: unknown;

  constructor(type: 'keydown' | 'keyup', key: string, code: string, target: unknown) {
    this.type = type;
    this.key = key;
    this.code = code;
    this.target = target;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

describe('InputManager defers to a focused control', () => {
  const listeners = new Map<string, Set<Listener>>();
  const dispatch = (event: FakeKeyEvent) => {
    for (const listener of listeners.get(event.type) ?? []) listener(event);
  };
  let inputManager: InputManager | null = null;
  const body = el('BODY');
  const select = el('SELECT');

  beforeEach(() => {
    listeners.clear();
    resetFocusOriginForTests();
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: Listener) => {
        const bucket = listeners.get(type) ?? new Set<Listener>();
        bucket.add(listener);
        listeners.set(type, bucket);
      },
      removeEventListener: (type: string, listener: Listener) => listeners.get(type)?.delete(listener),
    });
    useEngineStore.setState({ engineMode: 'one-hand', scopeStartMidi: 60, playMode: false, fingeringMode: 'off' });
    vi.spyOn(practiceEngine, 'handleNoteOn').mockImplementation(() => {});
    vi.spyOn(practiceEngine, 'handleNoteOff').mockImplementation(() => {});
    inputManager = new InputManager(
      { noteOn: vi.fn(), noteOff: vi.fn(), warm: vi.fn().mockResolvedValue(undefined) } as unknown as AudioEngine,
      () => 60,
    );
  });

  afterEach(() => {
    inputManager?.destroy();
    inputManager = null;
    useEngineStore.setState({
      engineMode: 'two-hand',
      twoHandKeyBindings: cloneTwoHandKeyBindings(DEFAULT_TWO_HAND_KEY_BINDINGS),
    });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('plays nothing and leaves the default alone for a letter typed into a select', () => {
    const keydown = new FakeKeyEvent('keydown', 'a', 'KeyA', select);
    dispatch(keydown);

    expect(practiceEngine.handleNoteOn).not.toHaveBeenCalled();
    expect(keydown.defaultPrevented).toBe(false);
  });

  it('still plays and claims the key on the page body', () => {
    const keydown = new FakeKeyEvent('keydown', 'a', 'KeyA', body);
    dispatch(keydown);

    expect(practiceEngine.handleNoteOn).toHaveBeenCalledWith(60);
    expect(keydown.defaultPrevented).toBe(true);
  });

  it('releases a note pressed on the body even when the keyup lands on a control', () => {
    dispatch(new FakeKeyEvent('keydown', 'a', 'KeyA', body));
    const keyup = new FakeKeyEvent('keyup', 'a', 'KeyA', select);
    dispatch(keyup);

    expect(practiceEngine.handleNoteOff).toHaveBeenCalledWith(60);
    expect(keyup.defaultPrevented).toBe(false);
  });

  it('lets Tab through on the body: it is no longer a piano key', () => {
    const keydown = new FakeKeyEvent('keydown', 'Tab', 'Tab', body);
    dispatch(keydown);

    expect(practiceEngine.handleNoteOn).not.toHaveBeenCalled();
    expect(keydown.defaultPrevented).toBe(false);
  });
});
