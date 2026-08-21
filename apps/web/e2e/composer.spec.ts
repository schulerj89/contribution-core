import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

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

/**
 * Persistence, in a real browser with real IndexedDB.
 *
 * The unit tests use fake-indexeddb, which is a faithful spec implementation
 * but still not a browser: it does not survive a navigation, which is the
 * entire behaviour being claimed here.
 */

/**
 * Wait for edits to become DURABLE.
 *
 * Waits for "unsaved" to appear FIRST. Waiting only for "saved" is vacuous —
 * it is already true before you type — and a test that reloads on that signal
 * races the 500ms flush window and reads an empty database.
 */
async function waitForSaved(page: Page) {
  const stats = page.locator('.composer__stats');
  await expect(stats).toContainText('unsaved');
  await expect(stats).toContainText('· saved');
}

test.describe('draft persistence', () => {
  // No database cleanup here on purpose. Playwright gives each test a fresh
  // browser context with its own storage partition, and an explicit
  // `deleteDatabase` is actively harmful: it BLOCKS while the page holds a
  // connection, then completes later — wiping the draft in the middle of the
  // test that was verifying it.

  test('a draft survives a refresh', async ({ page }) => {
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' IMPORTANT WORK');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Second paragraph.');

    const before = await page.locator('.composer').innerText();
    await waitForSaved(page);

    await page.reload();
    await page.locator('.composer').waitFor();
    await expect(page.locator('.composer__recovery')).toContainText('recovered draft');
    expect(await page.locator('.composer').innerText()).toBe(before);
  });

  test('recovery is repeatable, not a one-shot', async ({ page }) => {
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' first');
    await waitForSaved(page);
    await page.reload();
    await page.locator('.composer').waitFor();
    await expect(page.locator('.composer__recovery')).toContainText('recovered');

    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' second');
    await waitForSaved(page);
    await page.reload();
    await page.locator('.composer').waitFor();

    const text = await page.locator('.composer').innerText();
    expect(text).toContain('first');
    expect(text).toContain('second');
  });

  test('does not duplicate text across repeated refreshes', async ({ page }) => {
    // The failure this guards is specific: a snapshot written with a stale
    // sequence number makes recovery replay operations it already contains,
    // and the draft grows a little more corrupt on every reload.
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' XYZ');
    await waitForSaved(page);

    for (let i = 0; i < 3; i += 1) {
      await page.reload();
      await page.locator('.composer').waitFor();
      await expect(page.locator('.composer__recovery')).toContainText('recovered');
    }

    const text = await page.locator('.composer').innerText();
    expect(text.match(/XYZ/g) ?? []).toHaveLength(1);
  });

  test('an empty database starts a fresh draft rather than failing', async ({ page }) => {
    await expect(page.locator('.composer__recovery')).toContainText('new draft');
    await expect(page.locator('.composer')).toContainText('Start composing.');
  });
});

/**
 * Offline queue and sync, driven through the UI.
 *
 * The network dial in the panel uses the same seeded profiles the unit tests
 * use, so a scenario demonstrated by hand here is the one CI runs.
 */
test.describe('offline sync', () => {
  const badge = (page: Page) => page.locator('.sync__badge');

  test('reaches synced on a good network', async ({ page }) => {
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' hello');
    await expect(badge(page)).toHaveText('synced', { timeout: 10_000 });
  });

  test('offline edit → reconnect → replay → ack', async ({ page }) => {
    // The milestone's exit criterion, end to end.
    await page.click('button:has-text("offline")');
    await expect(badge(page)).toHaveText('offline');

    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' written while offline');

    // Editing keeps working and the backlog is visible rather than silent.
    await expect(page.locator('.sync__facts')).toContainText('queued');
    await expect(page.locator('[data-block-id="b0"]')).toContainText('written while offline');

    await page.click('button:has-text("online")');
    await expect(badge(page)).toHaveText('synced', { timeout: 10_000 });
    await expect(page.locator('.sync__facts')).toContainText('nothing queued');
  });

  test('typing stays responsive while the network is down', async ({ page }) => {
    // The claim the whole architecture rests on: a failing network is not
    // allowed to touch the typing loop.
    await page.click('button:has-text("offline")');
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');

    for (const word of [' one', ' two', ' three']) await page.keyboard.type(word);
    await expect(page.locator('[data-block-id="b0"]')).toContainText('one two three');
  });

  test('survives an intermittent network without losing or duplicating text', async ({ page }) => {
    await page.click('button:has-text("intermittent")');
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' UNIQUE');

    await page.click('button:has-text("online")');
    await expect(badge(page)).toHaveText('synced', { timeout: 15_000 });

    const text = await page.locator('[data-block-id="b0"]').innerText();
    expect(text.match(/UNIQUE/g) ?? [], 'text was duplicated by a resend').toHaveLength(1);
  });

  test('a draft written offline still survives a refresh', async ({ page }) => {
    // Persistence and sync are independent: local durability must not depend
    // on the network being up.
    await page.click('button:has-text("offline")');
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' OFFLINE DRAFT');
    await waitForSaved(page);

    await page.reload();
    await page.locator('.composer').waitFor();
    await expect(page.locator('[data-block-id="b0"]')).toContainText('OFFLINE DRAFT');
  });
});
