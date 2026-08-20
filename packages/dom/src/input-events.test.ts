/**
 * The browser → intent mapping.
 *
 * A pure lookup over three fields (`inputType`, `data`, `dataTransfer`), so the
 * events here are structural stand-ins rather than real DOM objects — jsdom
 * cannot attach a `dataTransfer` to an InputEvent anyway, and constructing one
 * would test jsdom rather than this mapping.
 *
 * Previously at 50% branch coverage: only the handful of input types the editor
 * integration tests happened to dispatch were exercised. The declined cases
 * matter most — returning `null` there is what stops us from swallowing input
 * we cannot faithfully represent.
 */

import { describe, expect, it } from 'vitest';
import { intentFromInputEvent, intentFromKeyboardEvent } from './input-events.js';
import type { InputIntent } from './input-intent.js';

function inputEvent(
  inputType: string,
  options: { data?: string | null; pasteText?: string } = {},
): InputEvent {
  return {
    inputType,
    data: options.data ?? null,
    dataTransfer:
      options.pasteText === undefined
        ? null
        : { getData: (type: string) => (type === 'text/plain' ? options.pasteText : '') },
  } as unknown as InputEvent;
}

function keyEvent(
  key: string,
  modifiers: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {},
): KeyboardEvent {
  return {
    key,
    ctrlKey: modifiers.ctrl ?? false,
    metaKey: modifiers.meta ?? false,
    shiftKey: modifiers.shift ?? false,
    altKey: modifiers.alt ?? false,
  } as unknown as KeyboardEvent;
}

describe('text insertion', () => {
  it('maps insertText and insertReplacementText', () => {
    const expected: InputIntent = { kind: 'insertText', text: 'a' };
    expect(intentFromInputEvent(inputEvent('insertText', { data: 'a' }))).toEqual(expected);
    expect(intentFromInputEvent(inputEvent('insertReplacementText', { data: 'a' }))).toEqual(
      expected,
    );
  });

  it('declines insertText with no data rather than inserting nothing', () => {
    expect(intentFromInputEvent(inputEvent('insertText', { data: null }))).toBeNull();
  });

  it('accepts an empty string, which is a legal no-op', () => {
    // `""` is not `null`: the browser reporting an empty insertion is
    // different from reporting nothing at all. It flows through as a real
    // operation, and core's no-op semantics take it from there — version
    // advances, the inverse is empty, no undo entry is created.
    expect(intentFromInputEvent(inputEvent('insertText', { data: '' }))).toEqual({
      kind: 'insertText',
      text: '',
    });
  });
});

describe('paste and drop', () => {
  it('takes plain text from the clipboard', () => {
    expect(intentFromInputEvent(inputEvent('insertFromPaste', { pasteText: 'pasted' }))).toEqual({
      kind: 'insertText',
      text: 'pasted',
    });
  });

  it('falls back to event.data when there is no dataTransfer', () => {
    expect(intentFromInputEvent(inputEvent('insertFromPaste', { data: 'fallback' }))).toEqual({
      kind: 'insertText',
      text: 'fallback',
    });
  });

  it('declines an empty paste', () => {
    expect(intentFromInputEvent(inputEvent('insertFromPaste', { pasteText: '' }))).toBeNull();
    expect(intentFromInputEvent(inputEvent('insertFromPaste'))).toBeNull();
  });

  it('treats a drop like a paste', () => {
    expect(intentFromInputEvent(inputEvent('insertFromDrop', { pasteText: 'dropped' }))).toEqual({
      kind: 'insertText',
      text: 'dropped',
    });
  });

  it('takes only text/plain — rich paste would need sanitization we do not do', () => {
    const richOnly = {
      inputType: 'insertFromPaste',
      data: null,
      dataTransfer: { getData: (type: string) => (type === 'text/html' ? '<b>x</b>' : '') },
    } as unknown as InputEvent;
    expect(intentFromInputEvent(richOnly)).toBeNull();
  });
});

describe('block structure', () => {
  it('maps insertParagraph', () => {
    expect(intentFromInputEvent(inputEvent('insertParagraph'))).toEqual({ kind: 'insertParagraph' });
  });

  it('maps insertLineBreak to a paragraph split', () => {
    // The model has no soft-break node. Inventing one here would put DOM on
    // screen that the document cannot describe.
    expect(intentFromInputEvent(inputEvent('insertLineBreak'))).toEqual({
      kind: 'insertParagraph',
    });
  });
});

describe('deletion', () => {
  it('maps the directional deletes', () => {
    expect(intentFromInputEvent(inputEvent('deleteContentBackward'))).toEqual({
      kind: 'deleteBackward',
    });
    expect(intentFromInputEvent(inputEvent('deleteContentForward'))).toEqual({
      kind: 'deleteForward',
    });
  });

  it('maps cut and drag-away to a selection delete', () => {
    expect(intentFromInputEvent(inputEvent('deleteByCut'))).toEqual({ kind: 'deleteSelection' });
    expect(intentFromInputEvent(inputEvent('deleteByDrag'))).toEqual({ kind: 'deleteSelection' });
  });

  it('DECLINES word and line deletes rather than guessing a range', () => {
    // These report only a direction; the real range is in getTargetRanges().
    // Falling back to a single grapheme would delete the wrong amount of text,
    // so we hand them back to the browser and resync. A known gap, not a fix.
    for (const inputType of [
      'deleteWordBackward',
      'deleteWordForward',
      'deleteHardLineBackward',
      'deleteHardLineForward',
    ]) {
      expect(intentFromInputEvent(inputEvent(inputType)), inputType).toBeNull();
    }
  });
});

describe('formatting', () => {
  it('maps formatBold and formatItalic', () => {
    expect(intentFromInputEvent(inputEvent('formatBold'))).toEqual({
      kind: 'toggleMark',
      markType: 'bold',
    });
    expect(intentFromInputEvent(inputEvent('formatItalic'))).toEqual({
      kind: 'toggleMark',
      markType: 'italic',
    });
  });

  it('declines formatting we do not model', () => {
    for (const inputType of ['formatUnderline', 'formatStrikeThrough', 'formatIndent']) {
      expect(intentFromInputEvent(inputEvent(inputType)), inputType).toBeNull();
    }
  });
});

describe('composition input types', () => {
  it('declines composition events, which the editor handles separately', () => {
    // These arrive while the browser owns the DOM mid-composition. Mapping them
    // to operations would apply an edit the model has no way to reconcile with
    // what compositionend later reports. Named explicitly rather than left to
    // the default case, because these are the ones that corrupt IME state.
    for (const inputType of ['insertCompositionText', 'deleteCompositionText']) {
      expect(intentFromInputEvent(inputEvent(inputType, { data: 'x' })), inputType).toBeNull();
    }
  });
});

describe('unknown input', () => {
  it('declines anything unrecognized', () => {
    // Declining means the caller does not preventDefault: the browser applies
    // its own behaviour and we resync. Silently swallowing would lose the
    // user's input outright.
    expect(intentFromInputEvent(inputEvent('historyUndo'))).toBeNull();
    expect(intentFromInputEvent(inputEvent('insertTranspose'))).toBeNull();
    expect(intentFromInputEvent(inputEvent(''))).toBeNull();
  });
});

describe('keyboard shortcuts', () => {
  it('ignores keys with no accelerator', () => {
    expect(intentFromKeyboardEvent(keyEvent('z'))).toBeNull();
    expect(intentFromKeyboardEvent(keyEvent('b'))).toBeNull();
  });

  it('maps undo and redo on both Ctrl and Cmd', () => {
    expect(intentFromKeyboardEvent(keyEvent('z', { ctrl: true }))).toBe('undo');
    expect(intentFromKeyboardEvent(keyEvent('z', { meta: true }))).toBe('undo');
    expect(intentFromKeyboardEvent(keyEvent('z', { ctrl: true, shift: true }))).toBe('redo');
    expect(intentFromKeyboardEvent(keyEvent('y', { ctrl: true }))).toBe('redo');
  });

  it('maps bold and italic', () => {
    expect(intentFromKeyboardEvent(keyEvent('b', { ctrl: true }))).toEqual({
      kind: 'toggleMark',
      markType: 'bold',
    });
    expect(intentFromKeyboardEvent(keyEvent('i', { meta: true }))).toEqual({
      kind: 'toggleMark',
      markType: 'italic',
    });
  });

  it('is case-insensitive, because Shift changes event.key', () => {
    // Ctrl+Shift+Z arrives as key "Z", not "z".
    expect(intentFromKeyboardEvent(keyEvent('Z', { ctrl: true, shift: true }))).toBe('redo');
    expect(intentFromKeyboardEvent(keyEvent('B', { ctrl: true }))).toEqual({
      kind: 'toggleMark',
      markType: 'bold',
    });
  });

  it('ignores accelerator combinations it does not own', () => {
    // Ctrl+C, Ctrl+V, Ctrl+A must reach the browser.
    for (const key of ['c', 'v', 'a', 's', 'ArrowLeft']) {
      expect(intentFromKeyboardEvent(keyEvent(key, { ctrl: true })), key).toBeNull();
    }
  });

  it('declines AltGr, which sets ctrlKey AND altKey on Windows and Linux', () => {
    // Without this, AltGr+B toggles bold and — because the caller
    // preventDefaults — whatever character that layout produces becomes
    // untypeable in the editor.
    for (const key of ['b', 'i', 'z', 'y']) {
      expect(intentFromKeyboardEvent(keyEvent(key, { ctrl: true, alt: true })), key).toBeNull();
    }
  });

  it('still accepts Cmd+Alt, which is not an AltGr equivalent', () => {
    expect(intentFromKeyboardEvent(keyEvent('b', { meta: true, alt: true }))).toEqual({
      kind: 'toggleMark',
      markType: 'bold',
    });
  });

  it('declines a plain Alt combination', () => {
    expect(intentFromKeyboardEvent(keyEvent('b', { alt: true }))).toBeNull();
  });
});
