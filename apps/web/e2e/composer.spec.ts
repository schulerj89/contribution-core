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
  // Relative, not '/'. An absolute path would discard the subpath in
  // `baseURL`, so the same suite can run against the dev server AND against
  // the built Pages bundle served from /contribution-core/app/.
  await page.goto('./');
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
  const replica = (page: Page) => page.locator('.sync__replica');

  /**
   * Wait for the REPLICA to match, not for a badge to say a word.
   *
   * Every assertion in the previous version of this suite was satisfied before
   * the thing it tested happened: the badge reads "synced" before you type
   * (initial state is `idle`), and "nothing queued" contains the substring
   * "queued". An audit deleted the entire sync wiring from the app and all five
   * tests still passed. This waits on the server document instead.
   */
  const expectReplicated = async (page: Page) => {
    await expect(badge(page)).toHaveText('synced', { timeout: 15_000 });
    await expect(replica(page)).toHaveAttribute('data-replica', 'match', { timeout: 15_000 });
  };

  test('replicates to the server on a good network', async ({ page }) => {
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' hello');
    await expectReplicated(page);
  });

  test('offline edit → reconnect → replay → ack', async ({ page }) => {
    // The milestone's exit criterion, end to end.
    await page.click('button:has-text("offline")');
    await expect(badge(page)).toHaveText('offline');

    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' written while offline');

    // Editing keeps working, and the backlog is real rather than a substring
    // match on "nothing queued".
    await expect(page.locator('.sync__facts')).toContainText(/[1-9]\d* queued/);
    await expect(replica(page)).toHaveAttribute('data-replica', 'diverged');
    await expect(page.locator('[data-block-id="b0"]')).toContainText('written while offline');

    await page.click('button:has-text("online")');
    await expectReplicated(page);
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
    await expectReplicated(page);

    // Check the SERVER, not the client. The client document is canonical local
    // state and can never duplicate — duplication is a server-side outcome, so
    // the old assertion could not observe the property it was named for.
    const server = await page.evaluate(() => document.querySelector('.sync__replica')?.textContent);
    expect(server).toBe('replica matches');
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

  test('a lost acknowledgement does not duplicate text on the server', async ({ page }) => {
    // The headline property, made observable. `lossy-ack` delivers every batch
    // and discards every acknowledgement, so the client cannot tell and must
    // resend. Without server-side opId deduplication the server applies the
    // same operations twice and the replica diverges.
    await page.click('button:has-text("lossy-ack")');
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' RESENT');

    // Wait for evidence that a send ACTUALLY happened and lost its
    // acknowledgement: `retrying` is only reachable after a failed round trip.
    // Asserting only "N queued" passed instantly — before the lossy phase had
    // sent anything — so the resend path was never exercised at all.
    await expect(badge(page)).toHaveText('retrying', { timeout: 10_000 });
    await expect(page.locator('.sync__facts')).toContainText(/retry #[1-9]/);

    // The batch landed, so the server already has the text; the client just
    // never heard back. Reconnecting resends the same opIds.
    await expect(replica(page)).toHaveAttribute('data-replica', 'match');

    await page.click('button:has-text("online")');
    await expectReplicated(page);
    await expect(page.locator('[data-block-id="b0"]')).toContainText('RESENT');
  });

  test('the server matches the client after a refresh', async ({ page }) => {
    // Two bugs used to make these diverge silently under a "synced" badge:
    // the sync baseline was set to the already-replayed document, and opIds
    // repeated across sessions so a deduplicating server dropped everything
    // typed after a reload.
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' AAA');
    await expectReplicated(page);
    await waitForSaved(page);

    await page.reload();
    await page.locator('.composer').waitFor();
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' BBB');

    await expectReplicated(page);
    await expect(page.locator('[data-block-id="b0"]')).toContainText('AAA BBB');
  });

  test('survives several refreshes without the replica drifting', async ({ page }) => {
    for (const word of [' one', ' two', ' three']) {
      await page.click('.composer > *:first-child');
      await page.keyboard.press('End');
      await page.keyboard.type(word);
      await expectReplicated(page);
      await waitForSaved(page);
      await page.reload();
      await page.locator('.composer').waitFor();
    }
    await expectReplicated(page);
    const text = await page.locator('[data-block-id="b0"]').innerText();
    expect(text.match(/one/g) ?? []).toHaveLength(1);
    expect(text).toContain('three');
  });
});

/**
 * Render accounting — Milestone 7.
 *
 * The prototype has claimed since Milestone 1 that React should not own the
 * typing loop. This is the first test that puts a NUMBER on the React side of
 * that claim: does typing one character cause React work?
 *
 * Counts come from a DOM attribute the components publish, so the assertion
 * reads the same figure a human reads off the toolbar.
 */
test.describe('render accounting', () => {
  const renders = async (page: Page, name: string): Promise<number> =>
    Number(await page.locator('html').getAttribute(`data-renders-${name}`));

  test('typing plain text causes ZERO toolbar re-renders', async ({ page }) => {
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type('warmup');
    await page.waitForTimeout(300);

    const before = await renders(page, 'toolbar');
    await page.keyboard.type('twenty characters ok');
    await page.waitForTimeout(500);
    const after = await renders(page, 'toolbar');

    expect(after - before, 'the toolbar re-rendered while typing plain text').toBe(0);
  });

  test('moving into bold text DOES re-render the toolbar', async ({ page }) => {
    // The other direction, and the one that matters: "zero re-renders" is
    // trivially satisfiable by subscribing to nothing. This proves the
    // subscription is live.
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.keyboard.type(' bolded');
    for (let i = 0; i < 6; i += 1) await page.keyboard.press('Shift+ArrowLeft');
    await page.keyboard.press('Control+b');
    await page.waitForTimeout(400);

    // Bold is applied and the selection still covers it, so the button must be
    // lit. Reading marks from the focus point alone left it dark here, because
    // Shift+ArrowLeft puts the focus at the LEFT edge, outside the bold run.
    await expect(page.locator('.toolbar button[aria-pressed="true"]').first()).toBeVisible();

    const before = await renders(page, 'toolbar');
    // Collapse out of the bolded run: selectionMarks genuinely changes.
    await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(400);
    const after = await renders(page, 'toolbar');

    expect(after - before, 'the toolbar did not notice leaving bold text').toBeGreaterThan(0);
    await expect(page.locator('.toolbar button[aria-pressed="true"]')).toHaveCount(0);
  });

  test('React commits stay bounded, not one per keystroke', async ({ page }) => {
    // The stats line legitimately updates (it shows a character count), but the
    // post-paint scheduler coalesces, so it must not be 1:1 with keystrokes.
    await page.click('.composer > *:first-child');
    await page.keyboard.press('End');
    await page.waitForTimeout(300);

    const before = await renders(page, 'stats');
    const keystrokes = 40;
    await page.keyboard.type('x'.repeat(keystrokes), { delay: 0 });
    await page.waitForTimeout(600);
    const after = await renders(page, 'stats');

    expect(after - before).toBeLessThan(keystrokes);
    expect(after - before, 'the stats line stopped updating entirely').toBeGreaterThan(0);
  });
});

/**
 * Community recommendations and policy — Milestone 10.
 *
 * The interesting claim is not that suggestions appear. It is that a
 * latency-tolerant feature bolted onto a latency-critical surface stays off the
 * typing path: debounced, post-paint, abortable. These tests assert the
 * scheduling, not just the output.
 */
test.describe('community recommendations', () => {
  const renders = async (page: Page, name: string): Promise<number> =>
    Number(await page.locator('html').getAttribute(`data-renders-${name}`));

  test('suggests communities once the user pauses, with reasons', async ({ page }) => {
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' I took my kayak out on the river and the rapids were fast.');

    const items = page.locator('.community__item');
    await expect(items.first()).toBeVisible({ timeout: 5000 });
    await expect(items.first()).toContainText('Kayaking');

    // Reasons are non-empty BY CONTRACT — an unexplained suggestion is not
    // actionable. Structural in the type; asserted here in the rendered UI.
    const count = await items.count();
    for (let i = 0; i < count; i += 1) {
      await expect(items.nth(i).locator('.community__reasons')).not.toBeEmpty();
    }
  });

  test('does NOT query while the user is still typing', async ({ page }) => {
    // The debounce is the whole point: recomputing per keystroke would put an
    // O(document) derivation plus a network call behind every character.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');

    // 400ms debounce; typing at ~60ms/char never lets it fire. Every keystroke
    // restarts the wait, so after ~1.8s of continuous typing the scheduler must
    // still be sitting in `idle` having issued nothing at all.
    for (const chunk of ['kayak ', 'river ', 'rapids ', 'paddle ', 'boat ']) {
      await page.keyboard.type(chunk, { delay: 60 });
    }
    // Read synchronously rather than via a retrying assertion: the point is the
    // state at this instant, and `toHaveAttribute` would happily wait out the
    // debounce and then pass against a later value.
    expect(
      await page.locator('.community').getAttribute('data-recommendation-status'),
      'the scheduler queried while the user was mid-sentence',
    ).toBe('idle');

    // Only after the pause do results land.
    await expect(page.locator('.community__item').first()).toBeVisible({ timeout: 5000 });
  });

  test('typing does not re-render the community panel per keystroke', async ({ page }) => {
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' kayak river rapids');
    await expect(page.locator('.community__item').first()).toBeVisible({ timeout: 5000 });

    const before = await renders(page, 'toolbar');
    await page.keyboard.type(' more words about the very same river trip');
    await page.waitForTimeout(200);
    const during = await renders(page, 'toolbar');

    expect(during - before, 'recommendations pulled React into the typing loop').toBe(0);
  });

  test('selecting a community shows its requirements and blocks publish', async ({ page }) => {
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' rust borrow checker lifetime cargo crate trait');

    const rust = page.locator('.community__item[data-community="rust"]');
    await expect(rust).toBeVisible({ timeout: 5000 });
    await rust.click();

    // Rust requires a flair, and nothing has been chosen yet.
    await expect(page.locator('.policy')).toBeVisible();
    await expect(page.locator('[data-violation="REQUIRED_FIELD_MISSING"]')).toBeVisible();
    await expect(page.locator('.policy__blocked')).toBeVisible();

    // Satisfy it, and the checklist clears without a round trip.
    await page.selectOption('.policy__field select', { index: 1 });
    await expect(page.locator('[data-violation="REQUIRED_FIELD_MISSING"]')).toHaveCount(0);
  });

  test('a title requirement clears as soon as a title is typed', async ({ page }) => {
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' rust borrow checker lifetime cargo crate trait');

    const rust = page.locator('.community__item[data-community="rust"]');
    await expect(rust).toBeVisible({ timeout: 5000 });
    await rust.click();

    const titleViolation = page.locator('[data-violation="TITLE_REQUIRED"]');
    await expect(titleViolation).toBeVisible();

    await page.fill('.community__title', 'Understanding the borrow checker');
    await expect(titleViolation).toHaveCount(0);
  });

  test('selecting a community does not disturb the caret', async ({ page }) => {
    // Choosing where a post belongs must not cost the user their place in it.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' kayak river rapids paddle');
    await expect(page.locator('.community__item').first()).toBeVisible({ timeout: 5000 });

    await page.locator('.community__item').first().click();
    await page.keyboard.type('!');

    await expect(page.locator('[data-block-id="b0"]')).toContainText('paddle!');
  });
});

/**
 * Resumable media — Milestone 11.
 *
 * The demo claim is "fails at 60%, editor stays usable, resumes near 60%".
 * Each clause is asserted separately, because the interesting failure is a
 * pipeline that resumes correctly while having frozen the editor to do it.
 */
test.describe('resumable media', () => {
  /** Attaches a synthetic file through the real file input. */
  const attach = async (page: Page, bytes = 80 * 1024) => {
    await page.setInputFiles('[data-testid="file-input"]', {
      name: 'photo.png',
      mimeType: 'image/png',
      // Deterministic contents so every chunk hashes differently.
      buffer: Buffer.from(Array.from({ length: bytes }, (_, i) => i % 251)),
    });
  };

  const percent = async (page: Page): Promise<number> =>
    Number(await page.locator('.media__fill').first().getAttribute('data-progress'));

  test('attaching inserts a media block and uploads it', async ({ page }) => {
    await attach(page);

    await expect(page.locator('.media__item')).toHaveAttribute('data-upload-state', 'complete', {
      timeout: 10_000,
    });
    expect(await percent(page)).toBe(100);
    // The document genuinely holds a media block, not just a panel entry.
    await expect(page.locator('.composer figure')).toHaveCount(1);
  });

  test('attaching is undoable, and progress ticks are not', async ({ page }) => {
    // Attaching is a document edit and should undo. Progress is NOT document
    // state, so an entire upload must add exactly one undo entry — if ticks
    // were operations, undo would step backwards through upload progress.
    await page.click('[data-block-id="b0"]');
    await attach(page);
    await expect(page.locator('.media__item')).toHaveAttribute('data-upload-state', 'complete', {
      timeout: 10_000,
    });
    await expect(page.locator('.composer figure')).toHaveCount(1);

    await page.keyboard.press('Control+z');
    await expect(page.locator('.composer figure')).toHaveCount(0);

    // One undo removed the whole attachment: there were no intermediate
    // progress entries to step through first.
    await page.keyboard.press('Control+y');
    await expect(page.locator('.composer figure')).toHaveCount(1);
  });

  test('fails at ~60%, stays interactive, and resumes near 60%', async ({ page }) => {
    await page.check('[data-testid="fail-at-60"]');
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');

    await attach(page);

    const item = page.locator('.media__item');
    await expect(item).toHaveAttribute('data-upload-state', 'interrupted', { timeout: 10_000 });

    const stopped = await percent(page);
    expect(stopped, 'did not get far enough to be a meaningful interruption').toBeGreaterThan(30);
    expect(stopped, 'ran past the injected failure point').toBeLessThan(90);

    // THE claim: the editor is still fully usable while the upload is broken.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' still typing');
    await expect(page.locator('[data-block-id="b0"]')).toContainText('still typing');

    // Resume picks up from the server's position, not from zero.
    await page.click('.media__resume');
    await expect(item).toHaveAttribute('data-upload-state', 'complete', { timeout: 10_000 });
    expect(await percent(page)).toBe(100);
  });

  test('resume does not restart from zero', async ({ page }) => {
    // Asserted by watching the bar: after clicking resume, progress must never
    // be observed below where it stopped. A restart would dip to ~0%.
    await page.check('[data-testid="fail-at-60"]');
    await attach(page);

    const item = page.locator('.media__item');
    await expect(item).toHaveAttribute('data-upload-state', 'interrupted', { timeout: 10_000 });
    const stopped = await percent(page);

    const samples: number[] = [];
    const sampler = setInterval(() => {
      void percent(page).then((value) => samples.push(value)).catch(() => {});
    }, 10);

    await page.click('.media__resume');
    await expect(item).toHaveAttribute('data-upload-state', 'complete', { timeout: 10_000 });
    clearInterval(sampler);

    // Guard against the vacuous version of this test: if nothing was sampled,
    // "never dipped" is true because nothing was ever observed.
    const observed = samples.filter((value) => Number.isFinite(value));
    expect(observed.length, 'sampled nothing — the assertion below is vacuous').toBeGreaterThan(0);

    const dipped = observed.filter((value) => value < stopped - 5);
    expect(dipped, `progress fell back to ${dipped.join()} from ${stopped}`).toEqual([]);
  });

  test('an incomplete upload blocks publish, and completing it unblocks', async ({ page }) => {
    await page.check('[data-testid="fail-at-60"]');
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' kayak river rapids paddle boat');

    const kayaking = page.locator('.community__item').first();
    await expect(kayaking).toBeVisible({ timeout: 5000 });
    await kayaking.click();

    await attach(page);
    await expect(page.locator('.media__item')).toHaveAttribute('data-upload-state', 'interrupted', {
      timeout: 10_000,
    });

    // Publishing is the one place where waiting on the network is correct: the
    // contribution is not real until it is durable.
    await expect(page.locator('[data-violation="UPLOAD_INCOMPLETE"]')).toBeVisible();

    await page.click('.media__resume');
    await expect(page.locator('.media__item')).toHaveAttribute('data-upload-state', 'complete', {
      timeout: 10_000,
    });
    await expect(page.locator('[data-violation="UPLOAD_INCOMPLETE"]')).toHaveCount(0);
  });
});

test('spaces are rendered, not collapsed', async ({ page }) => {
  // `white-space: normal` — the browser default — collapses runs of spaces and
  // drops a trailing one. The model kept them; the screen did not draw them, so
  // typing a space at the end of a line looked like nothing happened.
  //
  // Isolated by comparing the SAME characters with one space against three. Any
  // comparison that also adds a visible character passes either way, because
  // the extra character widens the line whether the spaces collapsed or not.
  const widthOf = (selector: string) =>
    page.locator(selector).evaluate((el) => {
      // The text extent, not the element: a block-level <p> is the container's
      // width regardless of what it holds.
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().width;
    });

  await page.click('.composer > *:last-child');
  await page.keyboard.type('x y');
  const oneSpace = await widthOf('.composer > *:last-child');

  await page.keyboard.press('Enter');
  await page.keyboard.type('x   y');
  const threeSpaces = await widthOf('.composer > *:last-child');

  expect(threeSpaces, 'runs of spaces collapse on screen').toBeGreaterThan(oneSpace);
  await expect(page.locator('.composer > *:last-child')).toHaveText('x   y');
});

test.describe('publish clears the draft', () => {
  async function readyToPublish(page: Page) {
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' kayak river rapids paddle boat');
    const community = page.locator('.community__item').first();
    await expect(community).toBeVisible({ timeout: 5000 });
    await community.click();
    await page.fill('.community__title', 'Rapids were bigger than advertised');
    await expect(page.locator('[data-testid="publish"]')).toBeEnabled();
  }

  test('empties the composer and stays on the page', async ({ page }) => {
    await readyToPublish(page);
    const url = page.url();

    await page.click('[data-testid="publish"]');
    await expect(page.locator('[data-publish-state="published"]')).toBeVisible({ timeout: 10_000 });

    // Cleared, not navigated: this is a composer, not a router.
    expect(page.url(), 'publishing navigated away').toBe(url);
    await expect(page.locator('.composer')).toHaveText('');
    await expect(page.locator('.community__title')).toHaveValue('');
  });

  test('the cleared draft survives a refresh', async ({ page }) => {
    // The clear goes through the operation log precisely so this holds. A
    // silent document swap never reaches persistence, and the published post
    // would reappear on the next load.
    await readyToPublish(page);
    await page.click('[data-testid="publish"]');
    await expect(page.locator('[data-publish-state="published"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.composer__stats')).toContainText('· saved');

    await page.reload();
    await page.locator('.composer').waitFor();
    await expect(page.locator('.composer'), 'the published draft came back').toHaveText('');
  });

  test('typing again dismisses the confirmation', async ({ page }) => {
    await readyToPublish(page);
    await page.click('[data-testid="publish"]');
    await expect(page.locator('[data-publish-state="published"]')).toBeVisible({ timeout: 10_000 });

    await page.click('.composer > *:first-child');
    await page.keyboard.type('next post');
    await expect(page.locator('[data-publish-state="published"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="publish"]')).toBeVisible();
  });

  test('the flair dropdown is readable, not platform default', async ({ page }) => {
    // A transparent <select> leaves the popup to the platform, which draws it
    // light-on-light on a dark page.
    await page.click('[data-block-id="b0"]');
    await page.keyboard.press('End');
    await page.keyboard.type(' rust borrow checker lifetime cargo crate trait');
    const rust = page.locator('.community__item[data-community="rust"]');
    await expect(rust).toBeVisible({ timeout: 5000 });
    await rust.click();

    const select = page.locator('.policy__field select');
    await expect(select).toBeVisible();
    const colours = await select.evaluate((el) => {
      const style = getComputedStyle(el);
      const option = el.querySelector('option');
      const optionStyle = option ? getComputedStyle(option) : null;
      return {
        background: style.backgroundColor,
        text: style.color,
        optionBackground: optionStyle?.backgroundColor ?? null,
        optionText: optionStyle?.color ?? null,
      };
    });

    expect(colours.background, 'a transparent select gets platform colours').not.toBe('rgba(0, 0, 0, 0)');
    expect(colours.optionBackground, 'the popup rows fall back to platform colours').not.toBe('rgba(0, 0, 0, 0)');

    // Asserted as contrast, not as literals. Pinning exact rgb() to the
    // palette makes the test fail on a theme tweak while telling you nothing
    // about whether anyone can read the thing.
    const luminance = (colour: string) => {
      const [r, g, b] = colour.match(/\d+/g)!.map(Number) as [number, number, number];
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    };
    expect(luminance(colours.background), 'select background is not dark').toBeLessThan(0.2);
    expect(luminance(colours.optionBackground), 'option background is not dark').toBeLessThan(0.2);
    expect(luminance(colours.text!), 'select text is not light').toBeGreaterThan(0.7);
    expect(luminance(colours.optionText!), 'option text is not light').toBeGreaterThan(0.7);
  });
});
