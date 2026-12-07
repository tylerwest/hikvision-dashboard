import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const OUT = path.join(process.cwd(), '../../private/docs/walkthroughs/phase-16');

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

test.use({ viewport: { width: 1440, height: 1000 } });

test('capture the channel editors from the live container', async ({ page }) => {
  test.setTimeout(240_000);

  await page.goto('/channels');
  await expect(page.getByRole('heading', { name: 'Channels', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Edit channel' }).first().click();
  await page.getByRole('tab', { name: 'Motion' }).click();
  await expect(page.getByRole('heading', { name: 'Motion detection grid' })).toBeVisible();

  await page.getByRole('button', { name: 'Clear all' }).click();
  await dragAcrossCells(page, [30, 31, 32, 33, 34, 35]);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(OUT, 'motion.png'), fullPage: true });
  await page.getByRole('button', { name: 'Reset' }).click();

  await page.getByRole('tab', { name: 'OSD' }).click();
  await expect(page.getByRole('heading', { name: 'OSD overlays' })).toBeVisible();
  const rows = page.getByRole('list', { name: 'Overlays' }).getByRole('button');
  await expect(rows).toHaveCount(10);

  await rows.nth(2).click();
  await page.getByLabel('Text', { exact: true }).fill('Loading bay');
  await page.getByRole('checkbox', { name: 'Show this text overlay' }).check();
  await page.getByLabel('X', { exact: true }).fill('48');
  await page.getByLabel('Y', { exact: true }).fill('48');

  await rows.nth(3).click();
  await page.getByLabel('Text', { exact: true }).fill('Gate');
  await page.getByRole('checkbox', { name: 'Show this text overlay' }).check();
  await page.getByLabel('X', { exact: true }).fill('380');
  await page.getByLabel('Y', { exact: true }).fill('300');

  await rows.nth(2).click();
  await expect(page.getByRole('heading', { name: 'Editing Text 1' })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: path.join(OUT, 'osd.png'), fullPage: true });
  await page.getByRole('button', { name: 'Reset' }).click();
});
