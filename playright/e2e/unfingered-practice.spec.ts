import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

/**
 * Two-hand practice on a score with no engraved fingerings and auto-fingering
 * off (the harness loads with auto-fingering off). The step cannot be matched by
 * finger, so practice holds with a notice instead of scoring every press wrong;
 * turning auto-fingering on restores normal play.
 */

const here = dirname(fileURLToPath(import.meta.url));
const UNFINGERED_XML = readFileSync(join(here, '../src/assets/constant-moderato.musicxml'), 'utf8');
const FINGER_KEYS = ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyV', 'KeyN', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft'];

test('two-hand practice on an unfingered score holds with a notice, then plays once auto-fingered', async ({ page }) => {
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.__playrightE2E));
  await page.evaluate(() => window.__playrightE2E!.setTutorialOpen(false));
  await page.evaluate(() => window.__playrightE2E!.setEngineMode('two-hand'));
  await page.evaluate((xml) => window.__playrightE2E!.loadXml(xml, 'unfingered'), UNFINGERED_XML);
  await page.evaluate(() => window.__playrightE2E!.startPractice());

  const notice = page.getByTestId('practice-needs-fingering');
  await expect(notice).toBeVisible();
  expect(await page.evaluate(() => window.__playrightE2E!.getExpectedFingerKeyCodes())).toEqual([]);

  // Every finger key: nothing expected, so nothing is wrong and nothing advances.
  const noteOnsBefore = await page.evaluate(() => window.__playrightE2E!.getAudioNoteOnCount());
  for (const key of FINGER_KEYS) {
    await page.keyboard.press(key);
  }
  expect(await page.evaluate(() => window.__playrightE2E!.getStepIndex())).toBe(0);
  expect(await page.evaluate(() => window.__playrightE2E!.getAudioNoteOnCount())).toBe(noteOnsBefore);
  await expect(page.getByTestId('practice-wrong-count')).toHaveCount(0);
  await expect(page.getByTestId('practice-accuracy')).toHaveCount(0);

  // Turn auto-fingering on through the real setting.
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.locator('#auto-fingering-toggle').check();
  await page.mouse.click(5, 400);
  await expect(notice).toBeHidden({ timeout: 20_000 });

  const expectedKeys = await page.evaluate(() => window.__playrightE2E!.getExpectedFingerKeyCodes());
  expect(expectedKeys.length).toBeGreaterThan(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const key of new Set(expectedKeys)) {
    await page.keyboard.down(key);
  }
  await expect.poll(() => page.evaluate(() => window.__playrightE2E!.getStepIndex())).toBeGreaterThan(0);
  for (const key of new Set(expectedKeys)) {
    await page.keyboard.up(key);
  }
  await expect(page.getByTestId('practice-wrong-count')).toHaveCount(0);
});
