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
