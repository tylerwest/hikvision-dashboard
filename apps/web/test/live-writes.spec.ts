import { expect, test } from '@playwright/test';

const LIVE =
  process.env.REQUIRE_LIVE === '1' && Boolean(process.env.NVR_USER && process.env.NVR_PASS);

/**
 * Reversible live round-trip against the lab NVR: rename online channel 1,
 * verify the write survives a reload, restore it, then toggle one motion-grid
 * cell and restore that too. Offline channels (3 and 4) ignore name writes, so
 * the round-trip uses channel 1.
 */
test.describe('Live write round-trip', () => {
  test.skip(!LIVE, 'Set REQUIRE_LIVE=1 with NVR credentials to run the live write checks');

  test.skip(({ browserName }) => browserName !== 'chromium', 'Live write checks run on Chromium');

  test.setTimeout(240_000);

  test('renames channel 1 and round-trips the motion grid, then restores both', async ({
    page,
  }) => {
    await page.goto('/channels');
    await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();

    const channelCard = (id: number) => page.locator(`.channel-card[aria-label$="channel ${id}"]`);
    const closeEditor = () => page.getByRole('button', { name: 'Close editor' }).click();
    const card1 = channelCard(1);
    await expect(card1).toBeVisible();
    const originalName = (await card1.locator('h2').innerText()).trim();
    const temporaryName = originalName === 'Roundtrip Test' ? 'Front Door' : 'Roundtrip Test';

    try {
      // 1. Rename and verify persistence across a reload.
      await card1.getByRole('button', { name: 'Edit channel' }).click();
      await expect(page.getByRole('heading', { name: 'Channel name' })).toBeVisible();
      await page.getByLabel('Name').fill(temporaryName);
      await page.getByRole('button', { name: 'Save name' }).click();
      await expect(page.getByText('Name saved and verified.')).toBeVisible();
      await closeEditor();

      await page.reload();
      await expect(channelCard(1).locator('h2')).toHaveText(temporaryName);
    } finally {
      // Restore the original name even if an assertion above fails.
      const card = channelCard(1);
      if (await card.getByRole('button', { name: 'Editing' }).isVisible()) {
        await page.getByLabel('Name').fill(originalName);
        await page.getByRole('button', { name: 'Save name' }).click();
        await expect(page.getByText('Name saved and verified.')).toBeVisible();
        await closeEditor();
      } else {
        await card.getByRole('button', { name: 'Edit channel' }).click();
        await page.getByLabel('Name').fill(originalName);
        await page.getByRole('button', { name: 'Save name' }).click();
        await expect(page.getByText('Name saved and verified.')).toBeVisible();
        await closeEditor();
      }
      await page.reload();
      await expect(channelCard(1).locator('h2')).toHaveText(originalName);
    }

    // 2. Motion grid: toggle the first cell, confirm it survives a reload, then
    // put the original grid back.
    await channelCard(1).getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Motion' }).click();
    await expect(page.getByRole('heading', { name: 'Motion detection grid' })).toBeVisible();

    const firstCell = page.locator('.motion-cell').first();
    const initial = (await firstCell.getAttribute('aria-pressed')) === 'true';
    await firstCell.click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Motion grid saved and verified.')).toBeVisible();
    await closeEditor();

    await page.reload();
    await channelCard(1).getByRole('button', { name: 'Edit channel' }).click();
    await page.getByRole('tab', { name: 'Motion' }).click();
    const reloadedCell = page.locator('.motion-cell').first();
    await expect(reloadedCell).toHaveAttribute('aria-pressed', String(!initial));

    // Restore the original cell state.
    await reloadedCell.click();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Motion grid saved and verified.')).toBeVisible();
    await closeEditor();

    // 3. Audit log records the channel name and motion writes.
    await page.goto('/system/audit');
    await expect(page.getByRole('heading', { name: 'Audit log', level: 1 })).toBeVisible();
    await expect(page.getByText(/channel\.name\.write/).first()).toBeVisible();
    await expect(page.getByText(/editor\.motion\.write/).first()).toBeVisible();
  });
});
