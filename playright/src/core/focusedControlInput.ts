/**
 * When the keyboard belongs to a focused control instead of the piano.
 *
 * The whole app is a keyboard instrument, so its piano, finger-key and shortcut
 * listeners all run on window. Without this rule they swallowed every key app-wide:
 * Tab could never reach a button, arrows never moved the tempo slider or a select,
 * and a letter typed into a focused select played a note. Every keyboard capture
 * site calls keyboardBelongsToFocusedControl() and stands down entirely (no note,
 * no shortcut, no preventDefault) when it is true, the same way every site defers
 * to selectInputBlocked for modals. Releases are the exception: a key pressed on
 * the page and released after focus moved still has to stop its note.
 *
 * Two kinds of control:
 *  - Value controls (text and range inputs, selects, textareas, contenteditable,
 *    and roles that take typed or arrow input) always own the keyboard.
 *  - Button-like controls own it only when focus arrived by keyboard. A mouse
 *    click leaves focus on the button it pressed, and the core flow is "click
 *    Start, then play", so a clicked button must not mute the piano. :focus-visible
 *    cannot tell these apart: Chromium turns it on at the first keydown after a
 *    click, before any listener runs. So focus origin is tracked here instead.
 */

const BUTTON_LIKE_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'file',
  'color',
  'image',
]);

const VALUE_ROLES = new Set([
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'slider',
  'spinbutton',
  'menu',
  'menubar',
  'grid',
  'tree',
  'treegrid',
]);

const BUTTON_LIKE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
]);

/** The element that last received focus from a pointer press, if focus has not moved since. */
let pointerFocusedElement: unknown = null;
let pointerPressPending = false;
let focusOriginTracked = false;

/**
 * Start tracking whether focus arrived by pointer or keyboard. Call once at app
 * start (InputManager does). A no-op outside a browser and on repeat calls.
 */
export function installFocusOriginTracking(): void {
  if (focusOriginTracked || typeof document === 'undefined') {
    return;
  }

  focusOriginTracked = true;
  document.addEventListener('pointerdown', () => {
    pointerPressPending = true;
  }, { capture: true });
  document.addEventListener('keydown', () => {
    pointerPressPending = false;
  }, { capture: true });
  document.addEventListener('focusin', (event) => {
    pointerFocusedElement = pointerPressPending ? event.target : null;
  }, { capture: true });
}

interface ElementLike {
  tagName: string;
  getAttribute(name: string): string | null;
  isContentEditable?: boolean;
  type?: string;
}

function asElement(target: EventTarget | null): ElementLike | null {
  const candidate = target as Partial<ElementLike> | null;
  return candidate &&
    typeof candidate.tagName === 'string' &&
    typeof candidate.getAttribute === 'function'
    ? (candidate as ElementLike)
    : null;
}

function isValueControl(element: ElementLike): boolean {
  const tag = element.tagName.toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }

  if (tag === 'INPUT') {
    const type = (element.getAttribute('type') ?? 'text').toLowerCase();
    return type !== 'hidden' && !BUTTON_LIKE_INPUT_TYPES.has(type);
  }

  if (element.isContentEditable) {
    return true;
  }

  return VALUE_ROLES.has(element.getAttribute('role') ?? '');
}

function isButtonLikeControl(element: ElementLike): boolean {
  const tag = element.tagName.toUpperCase();
  if (tag === 'BUTTON' || tag === 'SUMMARY') {
    return true;
  }

  if (tag === 'A' && element.getAttribute('href') !== null) {
    return true;
  }

  if (tag === 'INPUT') {
    return BUTTON_LIKE_INPUT_TYPES.has((element.getAttribute('type') ?? '').toLowerCase());
  }

  return BUTTON_LIKE_ROLES.has(element.getAttribute('role') ?? '');
}

/**
 * True when this key event belongs to the focused control, so piano, finger-key
 * and shortcut handling must ignore it and leave the browser default alone.
 * Keydown targets the focused element (or body when nothing is focused).
 */
export function keyboardBelongsToFocusedControl(event: Pick<KeyboardEvent, 'target'>): boolean {
  const element = asElement(event.target);
  if (element === null) {
    return false;
  }

  if (isValueControl(element)) {
    return true;
  }

  if (isButtonLikeControl(element)) {
    return element !== pointerFocusedElement;
  }

  return false;
}

/** Test-only: forget focus origin, as on a fresh page. */
export function resetFocusOriginForTests(): void {
  pointerFocusedElement = null;
  pointerPressPending = false;
}

/** Test-only: mark `element` as focused by a pointer press. */
export function markPointerFocusedForTests(element: unknown): void {
  pointerFocusedElement = element;
}
