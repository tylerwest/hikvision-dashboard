import { expect, test } from '@playwright/test';

const LIVE =
  process.env.REQUIRE_LIVE === '1' && Boolean(process.env.NVR_USER && process.env.NVR_PASS);

test.describe('System overlays acceptance', () => {
  test.skip(!LIVE, 'Set REQUIRE_LIVE=1 with NVR credentials to run the live checks');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Live checks run on Chromium');
  test.setTimeout(180_000);

  test('lists and round-trips the date/time and channel-name overlays', async ({ page }) => {
    await page.goto('/channels');
    await page.getByRole('button', { name: 'Edit channel' }).first().click();
    await page.getByRole('tab', { name: 'OSD' }).click();
    await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();

    const rows = page.getByRole('list', { name: 'Overlays' }).getByRole('button');
    await expect(rows).toHaveCount(10);
    await expect(rows.nth(0)).toContainText('Date & time');
    await expect(rows.nth(1)).toContainText('Channel name');

    await rows.nth(0).click();
    await expect(page.getByRole('heading', { name: 'Editing date & time' })).toBeVisible();
    const dateShown = page.getByRole('checkbox', { name: 'Show date & time overlay' });
    const dateX = page.getByLabel('X', { exact: true });
    const dateY = page.getByLabel('Y', { exact: true });
    const originalDate = {
      enabled: await dateShown.isChecked(),
      x: await dateX.inputValue(),
      y: await dateY.inputValue(),
    };

    await rows.nth(1).click();
    await expect(page.getByRole('heading', { name: 'Editing channel name' })).toBeVisible();
    const channelShown = page.getByRole('checkbox', { name: 'Show channel name overlay' });
    const channelX = page.getByLabel('X', { exact: true });
    const channelY = page.getByLabel('Y', { exact: true });
    const originalChannel = {
      enabled: await channelShown.isChecked(),
      x: await channelX.inputValue(),
      y: await channelY.inputValue(),
    };

    await rows.nth(0).click();
    await dateShown.uncheck();
    await dateX.fill('100');
    await dateY.fill('100');
    await rows.nth(1).click();
    await channelShown.uncheck();
    await channelX.fill('200');
    await channelY.fill('200');

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();
    await expect(rows.nth(0)).toContainText('Disabled');
    await expect(rows.nth(1)).toContainText('Disabled');

    await rows.nth(0).click();
    await expect(dateShown).not.toBeChecked();
    await expect(dateX).toHaveValue('100');
    await expect(dateY).toHaveValue('96');
    await rows.nth(1).click();
    await expect(channelShown).not.toBeChecked();
    await expect(channelX).toHaveValue('200');
    await expect(channelY).toHaveValue('192');

    await rows.nth(0).click();
    if (originalDate.enabled) await dateShown.check();
    else await dateShown.uncheck();
    await dateX.fill(originalDate.x);
    await dateY.fill(originalDate.y);
    await rows.nth(1).click();
    if (originalChannel.enabled) await channelShown.check();
    else await channelShown.uncheck();
    await channelX.fill(originalChannel.x);
    await channelY.fill(originalChannel.y);

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();
    await expect(rows.nth(0)).toContainText(originalDate.enabled ? 'Enabled' : 'Disabled');
    await expect(rows.nth(1)).toContainText(originalChannel.enabled ? 'Enabled' : 'Disabled');
  });
});
