import { expect, test } from '@playwright/test';

/**
 * Real-browser behaviour.
 *
 * The jsdom unit tests cover the model and the patcher, but jsdom is not a
 * browser: it synthesizes `beforeinput` rather than generating it from real key
 * events, and its selection implementation is an approximation. Everything here
 * is a claim that can only be checked where a genuine input pipeline exists.
 */

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.locator('.composer').waitFor();
  // Fail loudly on anything the page logs — an editor that throws on every
  // keystroke can still look like it works.
  page.on('pageerror', (error) => {
    throw error;
  });
});

test('types real characters into the document', async ({ page }) => {
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.type(' Hello world.');

  await expect(page.locator('[data-block-id="b0"]')).toHaveText('Start composing. Hello world.');
});

test('Enter splits a block and typing continues in the new one', async ({ page }) => {
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second paragraph.');

  const blocks = page.locator('.composer > *');
  await expect(blocks).toHaveCount(3);
  await expect(blocks.nth(1)).toHaveText('Second paragraph.');
});

test('Backspace at the start of a block merges it into the previous one', async ({ page }) => {
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('joined');
  await page.keyboard.press('Home');
  await page.keyboard.press('Backspace');

  await expect(page.locator('[data-block-id="b0"]')).toHaveText('Start composing.joined');
});

test('Ctrl+B bolds the selection and produces a real <strong>', async ({ page }) => {
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.type(' bolded');
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('Control+b');

  await expect(page.locator('[data-block-id="b0"] strong')).toHaveText('bolded');
});

test('undo and redo run through the operation log, not browser history', async ({ page }) => {
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.type(' typed');
  await expect(page.locator('[data-block-id="b0"]')).toHaveText('Start composing. typed');

  await page.keyboard.press('Control+z');
  await expect(page.locator('[data-block-id="b0"]')).toHaveText('Start composing.');

  await page.keyboard.press('Control+Shift+z');
  await expect(page.locator('[data-block-id="b0"]')).toHaveText('Start composing. typed');
});

test('backspace removes a whole emoji, not half a surrogate pair', async ({ page }) => {
  // The concrete consequence of UTF-16 offsets. A naive implementation deletes
  // one code unit and leaves a lone surrogate on screen.
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.type('a😀');
  await expect(page.locator('[data-block-id="b0"]')).toContainText('a😀');

  await page.keyboard.press('Backspace');
  const text = await page.locator('[data-block-id="b0"]').innerText();
  expect(text.endsWith('a')).toBe(true);
  expect(text).not.toContain('\uD83D');
  expect(text).not.toContain('\uDE00');
});

test('the caret stays where the user expects across many keystrokes', async ({ page }) => {
  // Caret drift is the classic way a custom editor feels broken while every
  // model-level test still passes.
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('Home');
  await page.keyboard.type('12345');

  await expect(page.locator('[data-block-id="b0"]')).toHaveText('12345Start composing.');
});

test('typing does not accumulate stray DOM the model cannot describe', async ({ page }) => {
  await page.click('[data-block-id="b0"]');
  await page.keyboard.press('End');
  await page.keyboard.type(' abc');

  // Every element inside the composer must be something the renderer produces.
  const unknown = await page.locator('.composer').evaluate((host) => {
    const allowed = new Set(['P', 'H1', 'H2', 'H3', 'FIGURE', 'IMG', 'STRONG', 'EM', 'A', 'BR']);
    return Array.from(host.querySelectorAll('*'))
      .map((element) => element.tagName)
      .filter((tag) => !allowed.has(tag));
  });
  expect(unknown).toEqual([]);
});
