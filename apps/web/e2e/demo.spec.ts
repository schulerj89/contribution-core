import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * The 90-second demo, executed.
 *
 * docs/DEMO.md is the script a human reads. This file is the same script run by
 * a machine, in order, in a real browser — so "the demo works" is a test result
 * rather than a rehearsal that happened to go well once.
 *
 * Deliberately end-to-end and deliberately NOT isolated: the other spec files
 * check individual claims in isolation, which is what makes them good tests and
 * poor evidence that the whole journey holds together. Every step here is a
 * beat in the narrated demo, in the order it is narrated.
 */

test.describe('the 90-second demo', () => {
  const attach = async (page: Page, bytes = 80 * 1024) => {
    await page.setInputFiles('[data-testid="file-input"]', {
      name: 'river.png',
      mimeType: 'image/png',
      buffer: Buffer.from(Array.from({ length: bytes }, (_, i) => i % 251)),
    });
  };

  test('human has something to share → published contribution', async ({ page }) => {
    // Relative, not '/'. An absolute path would discard the subpath in
    // `baseURL`, so the same suite can run against the dev server AND against
    // the built Pages bundle served from /contribution-core/app/.
    await page.goto('./');
    await page.locator('.composer').waitFor();
    page.on('pageerror', (error) => {
      throw error;
    });

    // ---------------------------------------------------------------- 0:00
    // "Someone has something to share." Typing is the latency-critical part,
    // and the toolbar must not re-render for it.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');

    // Settle first. The composer's startup re-renders (wiring, draft recovery)
    // are still landing for a few hundred milliseconds after `.composer`
    // appears, and reading the counter before they finish measures startup
    // rather than the typing loop. The render-accounting tests in
    // composer.spec.ts warm up for the same reason; this one did not, and was
    // quietly relying on those renders happening to land before it looked.
    await page.keyboard.type('warmup');
    await page.waitForTimeout(400);

    const rendersBefore = Number(
      await page.locator('html').getAttribute('data-renders-toolbar'),
    );

    await page.keyboard.type(
      ' I took the kayak down the river this weekend and the rapids were bigger than the guide said.',
    );

    const rendersAfter = Number(
      await page.locator('html').getAttribute('data-renders-toolbar'),
    );
    expect(rendersAfter - rendersBefore, 'React was pulled into the typing loop').toBe(0);

    // ---------------------------------------------------------------- 0:15
    // "Format it." Rich text, through the same operation log as typing.
    await page.keyboard.press('Enter');
    await page.keyboard.type('Worth doing again.');
    for (let i = 0; i < 18; i += 1) await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Control+b');
    await expect(page.locator('.composer strong')).toHaveText('Worth doing again.');

    // ---------------------------------------------------------------- 0:25
    // "Where does this belong?" Recommendations arrive without touching the
    // typing path — they waited for a pause, and they explain themselves.
    const kayaking = page.locator('.community__item[data-community="kayaking"]');
    await expect(kayaking).toBeVisible({ timeout: 5000 });
    await expect(kayaking.locator('.community__reasons')).not.toBeEmpty();
    await kayaking.click();

    // ---------------------------------------------------------------- 0:35
    // "Satisfy the community's requirements." The checklist is derived from
    // policy, and publish is blocked until it is met.
    await expect(page.locator('.policy')).toBeVisible();
    await expect(page.locator('[data-testid="publish"]')).toBeDisabled();
    await expect(page.locator('[data-violation="TITLE_REQUIRED"]')).toBeVisible();

    await page.fill('.community__title', 'Rapids were bigger than advertised');
    await expect(page.locator('[data-violation="TITLE_REQUIRED"]')).toHaveCount(0);

    // ---------------------------------------------------------------- 0:45
    // "Add media, and break the network on purpose."
    await page.check('[data-testid="fail-at-60"]');
    await attach(page);

    const upload = page.locator('.media__item');
    await expect(upload).toHaveAttribute('data-upload-state', 'interrupted', { timeout: 10_000 });

    const stopped = Number(await page.locator('.media__fill').getAttribute('data-progress'));
    expect(stopped, 'interrupted too early to be a meaningful demo').toBeGreaterThan(30);

    // ---------------------------------------------------------------- 0:55
    // "The editor is still completely usable." This is the claim the whole
    // architecture exists to support, demonstrated at its least convenient
    // moment: mid-failure, mid-upload.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' Still typing while the upload is broken.');
    await expect(page.locator('[data-block-id="b0"]')).toContainText('Still typing');

    // An incomplete attachment blocks publish, with a reason.
    await expect(page.locator('[data-violation="UPLOAD_INCOMPLETE"]')).toBeVisible();
    await expect(page.locator('[data-testid="publish"]')).toBeDisabled();

    // ---------------------------------------------------------------- 1:05
    // "Resume — from where it stopped, not from zero."
    await page.click('.media__resume');
    await expect(upload).toHaveAttribute('data-upload-state', 'complete', { timeout: 10_000 });
    await expect(page.locator('[data-violation="UPLOAD_INCOMPLETE"]')).toHaveCount(0);

    // ---------------------------------------------------------------- 1:15
    // "Survive a refresh." The draft is local-first; the tab closing is not a
    // data-loss event.
    const before = await page.locator('.composer').innerText();

    // Wait for the flush, but do NOT wait to observe the transient "unsaved"
    // state first. composer.spec.ts does that to stop a bare "saved" check
    // being vacuous, and it is right to — but it is a race against the 500ms
    // batch window, and over a network the flush can already be done by the
    // time the assertion looks. It failed exactly that way against the
    // deployed site.
    //
    // Dropping it costs nothing here, because the real durability assertion in
    // this test is the text comparison after the reload below: if the flush had
    // not happened, the recovered draft would not match `before`.
    await expect(page.locator('.composer__stats')).toContainText('· saved');

    await page.reload();
    await page.locator('.composer').waitFor();
    await expect(page.locator('.composer__recovery')).toContainText('recovered draft');
    expect(await page.locator('.composer').innerText()).toBe(before);

    // ---------------------------------------------------------------- 1:25
    // "Publish." The one place where waiting on the network is correct.
    //
    // The reload cleared the in-memory upload session and the community
    // selection — both are session state, not draft state — so the demo
    // re-selects before publishing. That is honest: the DRAFT survives a
    // refresh, and this prototype never claimed the upload session does. See
    // MEDIA-PIPELINE.md on why the File handle cannot be persisted.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' ');

    const kayakingAgain = page.locator('.community__item[data-community="kayaking"]');
    await expect(kayakingAgain).toBeVisible({ timeout: 5000 });
    await kayakingAgain.click();
    await page.fill('.community__title', 'Rapids were bigger than advertised');

    const publish = page.locator('[data-testid="publish"]');
    await expect(publish).toBeEnabled();
    await publish.click();

    await expect(page.locator('[data-publish-state="published"]')).toContainText('r/Kayaking', {
      timeout: 10_000,
    });
  });
});
