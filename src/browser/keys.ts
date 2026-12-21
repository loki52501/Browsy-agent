// Key names as a model writes them ("Enter", "ctrl+a", "Shift+Tab", "Page_Down") turned into what CDP needs.

export type KeyPress = {
  key: string;
  code: string;
  keyCode: number;
  /** Bitmask: Alt 1, Control 2, Meta 4, Shift 8. */
  modifiers: number;
  /** What the press types into a field, when it types anything. */
  text?: string;
  /** Editing commands the browser runs for the chord (select all, paste, ...). */
  commands?: string[];
};

const named = (key: string, keyCode: number, text?: string, code = key): Omit<KeyPress, 'modifiers'> => ({ key, code, keyCode, ...(text === undefined ? {} : { text }) });

const NAMED: Record<string, Omit<KeyPress, 'modifiers'>> = {
  enter: named('Enter', 13, '\r'),
  tab: named('Tab', 9),
  escape: named('Escape', 27),
  backspace: named('Backspace', 8),
  delete: named('Delete', 46),
  space: named(' ', 32, ' ', 'Space'),
  arrowup: named('ArrowUp', 38),
  arrowdown: named('ArrowDown', 40),
  arrowleft: named('ArrowLeft', 37),
  arrowright: named('ArrowRight', 39),
  home: named('Home', 36),
  end: named('End', 35),
  pageup: named('PageUp', 33),
  pagedown: named('PageDown', 34),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, named(`F${i + 1}`, 112 + i)])),
};

const ALIASES: Record<string, string> = {
  return: 'enter',
  kp_enter: 'enter',
  esc: 'escape',
  del: 'delete',
  spacebar: 'space',
  up: 'arrowup',
  down: 'arrowdown',
  left: 'arrowleft',
  right: 'arrowright',
  page_up: 'pageup',
  page_down: 'pagedown',
  prior: 'pageup',
  next: 'pagedown',
};

const MODIFIERS: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, super: 4, win: 4, shift: 8 };
const SHIFT = 8;
const COMMANDS: Record<string, string> = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

function chord(text: string): KeyPress | string {
  // "+" is the separator and can also be the key: "+", "ctrl++".
  const parts = text === '+' ? ['+'] : text.endsWith('++') ? [...text.slice(0, -2).split('+'), '+'] : text.split('+');
  const last = parts.pop() ?? '';
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (bit === undefined) return `"${part}" in "${text}" is not a modifier. Use ctrl, alt, shift or meta.`;
    modifiers |= bit;
  }
  const lower = last.toLowerCase();
  const known = NAMED[ALIASES[lower] ?? lower];
  // A chord with Control, Alt or Meta is a shortcut: it types nothing.
  const types = (modifiers & ~SHIFT) === 0;
  if (known) {
    const { text: typed, ...key } = known;
    return { ...key, modifiers, ...(typed !== undefined && types ? { text: typed } : {}) };
  }
  if ([...last].length !== 1) return `"${last}" is not a key. Use a single character or a name such as Enter, Tab, Escape, ArrowDown, PageDown, Backspace.`;
  const shifted = (modifiers & SHIFT) !== 0 && /[a-z]/.test(last) ? last.toUpperCase() : last;
  const upper = last.toUpperCase();
  const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(last) ? `Digit${last}` : '';
  const command = types ? undefined : COMMANDS[lower];
  return {
    key: shifted,
    code,
    keyCode: /^[A-Z0-9]$/.test(upper) ? upper.charCodeAt(0) : 0,
    modifiers,
    ...(types ? { text: shifted } : {}),
    ...(command ? { commands: [command] } : {}),
  };
}

/** The presses in `keys`, in order ("Tab Tab Enter", "ctrl+a"), or a sentence saying which part is not a key. */
export function parseKeys(keys: string): KeyPress[] | string {
  const chords = keys.trim().split(/\s+/).filter(Boolean);
  if (chords.length === 0) return 'key needs at least one key, such as Enter or ctrl+a.';
  const presses: KeyPress[] = [];
  for (const text of chords) {
    const press = chord(text);
    if (typeof press === 'string') return press;
    presses.push(press);
  }
  return presses;
}
