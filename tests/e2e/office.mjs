import { test as base, expect } from '@playwright/test';
import { Office } from '../fixtures/office-server.mjs';
export const test = base.extend({
  office: async ({ browserName }, use) => {
    const office = new Office(browserName);
    try {
      await office.start();
      await use(office);
    } finally {
      await office.dispose();
    }
  },
});
export { expect };
export const button = (page, name) =>
  page.getByRole('button', { name, exact: typeof name === 'string' });
export async function openOffice(page, office) {
  await page.goto(office.url);
  await expect(button(page, '新建工作区').first()).toBeVisible();
}
