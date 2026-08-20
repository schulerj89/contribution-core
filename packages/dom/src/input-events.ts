/**
 * Browser events → InputIntent.
 *
 * The whole DOM-specific surface of input handling, kept deliberately thin so
 * the decision logic in input-intent.ts stays pure and platform-neutral.
 *
 * Returning `null` means "we do not handle this". The caller must then NOT
 * preventDefault — letting the browser apply its own behavior and resyncing
 * afterwards is recoverable; silently dropping the input is not.
 */

import type { InputIntent } from './input-intent.js';

export function intentFromInputEvent(event: InputEvent): InputIntent | null {
  switch (event.inputType) {
    case 'insertText':
    case 'insertReplacementText':
      return event.data === null ? null : { kind: 'insertText', text: event.data };

    case 'insertFromPaste':
    case 'insertFromDrop': {
      // Plain text only in this prototype. Accepting rich HTML means paste
      // sanitization, which is a genuinely hard problem and out of scope
      // (docs/TRADEOFFS.md §1).
      const text = event.dataTransfer?.getData('text/plain') ?? event.data;
      return text ? { kind: 'insertText', text } : null;
    }

    case 'insertParagraph':
      return { kind: 'insertParagraph' };

    case 'insertLineBreak':
      // Treated as a paragraph split: the model has no soft-break node, and
      // inventing one here would put DOM the model cannot describe on screen.
      return { kind: 'insertParagraph' };

    case 'deleteContentBackward':
      return { kind: 'deleteBackward' };

    case 'deleteContentForward':
      return { kind: 'deleteForward' };

    case 'deleteByCut':
    case 'deleteByDrag':
      return { kind: 'deleteSelection' };

    // Word- and line-granularity deletes report only their direction here; the
    // browser's own range is in getTargetRanges(). Falling back to a single
    // grapheme is wrong, so these are declined and left to the browser.
    case 'deleteWordBackward':
    case 'deleteWordForward':
    case 'deleteHardLineBackward':
    case 'deleteHardLineForward':
      return null;

    case 'formatBold':
      return { kind: 'toggleMark', markType: 'bold' };

    case 'formatItalic':
      return { kind: 'toggleMark', markType: 'italic' };

    default:
      return null;
  }
}

export type KeyboardCommand = InputIntent | 'undo' | 'redo';

/**
 * Keyboard shortcuts the browser does not surface as `beforeinput`.
 *
 * Undo/redo are intercepted here because the browser's native history has no
 * idea about our operation log — letting it run would desynchronize the DOM
 * from the model.
 */
export function intentFromKeyboardEvent(event: KeyboardEvent): KeyboardCommand | null {
  // Ctrl+Alt is AltGr on Windows and Linux: pressing it sets BOTH flags. Left
  // as a plain `ctrlKey` check, AltGr+B fires bold and — because the caller
  // preventDefaults — makes whatever character that layout produces untypeable
  // in the editor. Cmd+Alt is left alone; it is not an AltGr equivalent.
  const accel = event.metaKey || (event.ctrlKey && !event.altKey);
  if (!accel) return null;

  switch (event.key.toLowerCase()) {
    case 'z':
      return event.shiftKey ? 'redo' : 'undo';
    case 'y':
      return 'redo';
    case 'b':
      return { kind: 'toggleMark', markType: 'bold' };
    case 'i':
      return { kind: 'toggleMark', markType: 'italic' };
    default:
      return null;
  }
}
