import { devices, expect, test } from '@playwright/test';

test.use({ ...devices['Pixel 5'] });

/**
 * The editor must not fill the screen on a phone.
 *
 * `vh` does not shrink when the soft keyboard opens, so an editor sized as a
 * fraction of viewport height leaves nothing visible once a keyboard covers
 * ~40% of it. No device emulation catches this, because emulation has no
 * keyboard — so the budget is asserted directly instead.
 */
test('mobile-space', async ({ page }) => {
  await page.goto('./');
  await page.locator('.composer').waitFor();
  const vp = page.viewportSize()!;
  const box = (await page.locator('.composer').boundingBox())!;

  // Assume the keyboard takes 45% of the screen; the editor must still fit in
  // what is left, alongside the toolbar above it.
  const visibleWithKeyboard = vp.height * 0.55;
  console.log(`viewport ${vp.height}px, editor ${Math.round(box.height)}px, budget ${Math.round(visibleWithKeyboard)}px`);
  expect(box.height, 'the editor alone would fill the screen with a keyboard open')
    .toBeLessThan(visibleWithKeyboard);

  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(overflow, 'the page scrolls sideways on a phone').toBe(false);
});

/**
 * Real IME composition, driven through CDP.
 *
 * `Input.imeSetComposition` makes Chromium run its genuine composition
 * machinery — it fires the real events AND mutates the DOM itself, which is
 * the part a hand-written probe cannot fake and the part the bug lived in.
 * This is as close to a phone keyboard as an automated test gets.
 */
test('composed text lands correctly (real IME)', async ({ page, context }) => {
  await page.goto('./');
  await page.locator('.composer').waitFor();
  await page.tap('[data-block-id="b0"]');
  await page.keyboard.press('End');

  const cdp = await context.newCDPSession(page);
  const before = await page.locator('[data-block-id="b0"]').innerText();

  // Compose " kayak" the way a soft keyboard does: progressive composition,
  // then a commit.
  for (const partial of [' k', ' ka', ' kay', ' kaya', ' kayak']) {
    await cdp.send('Input.imeSetComposition', {
      text: partial,
      selectionStart: partial.length,
      selectionEnd: partial.length,
    });
  }
  await cdp.send('Input.insertText', { text: ' kayak' });
  await page.waitForTimeout(300);

  const after = await page.locator('[data-block-id="b0"]').innerText();
  expect(after, `composition mangled the text: ${JSON.stringify(after)}`).toBe(`${before} kayak`);

  // And the model agrees with the screen — a divergence here is the failure
  // that shows up later as text vanishing on the next keystroke.
  await page.keyboard.type('!');
  await expect(page.locator('[data-block-id="b0"]')).toHaveText(`${before} kayak!`);
});
