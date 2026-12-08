import { expect, test, type Page } from '@playwright/test';

const LIVE =
  process.env.REQUIRE_LIVE === '1' && Boolean(process.env.NVR_USER && process.env.NVR_PASS);

async function dragAcrossCells(page: Page, indexes: number[]) {
  const cells = page.locator('.motion-cell');
  await cells.nth(indexes[0]!).scrollIntoViewIfNeeded();
  const first = await cells.nth(indexes[0]!).boundingBox();
  if (!first) throw new Error('The first motion cell is not visible.');
  await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
  await page.mouse.down();
  for (const index of indexes.slice(1)) {
    const box = await cells.nth(index).boundingBox();
    if (!box) throw new Error(`The motion cell at index ${index} is not visible.`);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  }
  await page.mouse.up();
}

test.describe('Channel editor acceptance', () => {
  test.skip(!LIVE, 'Set REQUIRE_LIVE=1 with NVR credentials to run the live checks');
  test.skip(({ browserName }) => browserName !== 'chromium', 'Live checks run on Chromium');
  test.setTimeout(180_000);

  test('paints motion cells by dragging and undoes the stroke', async ({ page }) => {
    await page.goto('/channels');
    await page.getByRole('button', { name: 'Edit channel' }).first().click();
    await page.getByRole('tab', { name: 'Motion' }).click();
    await expect(page.getByRole('heading', { name: 'Motion detection grid' })).toBeVisible();

    const cells = page.locator('.motion-cell');
    await page.getByRole('button', { name: 'Clear all' }).click();
    const before = await Promise.all(
      [0, 1, 2].map((index) => cells.nth(index).getAttribute('aria-pressed')),
    );
    expect(before).toEqual(['false', 'false', 'false']);

    await dragAcrossCells(page, [0, 1, 2]);
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'true');
    }

    await page.getByRole('button', { name: 'Undo' }).click();
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'false');
    }
    await page.getByRole('button', { name: 'Redo' }).click();
    for (const index of [0, 1, 2]) {
      await expect(cells.nth(index)).toHaveAttribute('aria-pressed', 'true');
    }
  });

  test('lists OSD text boxes and round-trips a text change', async ({ page }) => {
    await page.goto('/channels');
    await page.getByRole('button', { name: 'Edit channel' }).first().click();
    await page.getByRole('tab', { name: 'OSD' }).click();
    await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();

    const rows = page.getByRole('list', { name: 'Overlays' }).getByRole('button');
    await expect(rows).toHaveCount(10);
    await expect(rows.nth(2)).toContainText('Text 1');

    await rows.nth(2).click();
    await expect(page.getByRole('heading', { name: 'Editing Text 1' })).toBeVisible();
    const text = page.getByLabel('Text', { exact: true });
    const shown = page.getByRole('checkbox', { name: 'Show this text overlay' });
    const x = page.getByLabel('X', { exact: true });
    const y = page.getByLabel('Y', { exact: true });
    const original = {
      text: await text.inputValue(),
      enabled: await shown.isChecked(),
      x: await x.inputValue(),
      y: await y.inputValue(),
    };

    await text.fill('Overlay check');
    await shown.check();
    await x.fill('48');
    await y.fill('48');
    await expect(rows.nth(2)).toContainText('Overlay check');
    await page.getByRole('button', { name: 'Text overlay 1' }).click();
    await expect(page.getByRole('heading', { name: 'Editing Text 1' })).toBeVisible();

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();

    await text.fill(original.text);
    if (original.enabled) await shown.check();
    else await shown.uncheck();
    await x.fill(original.x);
    await y.fill(original.y);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('OSD overlays saved and verified.')).toBeVisible();
    await expect(rows.nth(2)).toContainText(original.text || 'Empty');
  });
});
