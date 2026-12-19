import { expect, test, type Page } from '@playwright/test';

/**
 * The page is a keyboard instrument, but a focused control owns the keyboard
 * (src/core/focusedControlInput.ts): Tab navigates, arrows operate sliders and
 * selects, and nothing typed into a control plays a note. Piano input resumes
 * on the page body, including right after a mouse click on a button.
 */

const CONTROL_SELECTOR = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

async function ready(page: Page, mode: 'one-hand' | 'two-hand'): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.__playrightE2E));
  await page.evaluate(() => window.__playrightE2E!.setTutorialOpen(false));
  await page.waitForFunction(() => window.__playrightE2E!.getBlockingOverlayCount() === 0);
  await page.evaluate((m) => window.__playrightE2E!.setEngineMode(m), mode);
}

/** Tag every visible, enabled control inside `rootSelector`; returns how many. */
async function tagControls(page: Page, rootSelector: string, tag: string): Promise<number> {
  return page.evaluate(
    ({ rootSelector: root, selector, tag: name }) => {
      const scope = document.querySelector(root);
      if (!scope) return 0;
      let count = 0;
      for (const node of scope.querySelectorAll<HTMLElement>(selector)) {
        const disabled = (node as HTMLButtonElement).disabled === true;
        if (!disabled && node.checkVisibility()) {
          node.dataset.e2eTab = `${name}-${count}`;
          count += 1;
        }
      }
      return count;
    },
    { rootSelector, selector: CONTROL_SELECTOR, tag },
  );
}

/** Press Tab from the body until every tagged control has held focus (or give up). */
async function tabThrough(page: Page, prefix: string, expected: number): Promise<Set<string>> {
  const reached = new Set<string>();
  for (let press = 0; press < 250 && reached.size < expected; press += 1) {
    await page.keyboard.press('Tab');
    const id = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.e2eTab ?? null);
    if (id?.startsWith(prefix)) reached.add(id);
  }
  return reached;
}

test.describe('keyboard focus vs piano input', () => {
  test('Tab reaches every header control, and every settings control once the panel is open', async ({ page }) => {
    await ready(page, 'one-hand');

    const headerCount = await tagControls(page, 'header', 'header');
    expect(headerCount).toBeGreaterThan(3);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const headerReached = await tabThrough(page, 'header', headerCount);
    expect(headerReached.size).toBe(headerCount);

    // Open settings from the keyboard: Tab to the button, then Enter.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const settings = page.getByRole('button', { name: 'Settings' });
    for (let press = 0; press < 100 && !(await settings.evaluate((node) => node === document.activeElement)); press += 1) {
      await page.keyboard.press('Tab');
    }
    await expect(settings).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#tempo-factor-slider')).toBeVisible();

    const panelCount = await tagControls(page, 'body > div.fixed', 'panel');
    expect(panelCount).toBeGreaterThan(3);
    const panelReached = await tabThrough(page, 'panel', panelCount);
    expect(panelReached.size).toBe(panelCount);
  });

  test('arrows operate the tempo slider and both selects without shifting the piano scope', async ({ page }) => {
    await ready(page, 'one-hand');
    const scopeKeyBefore = await page.evaluate(() => window.__playrightE2E!.getPhysicalKeyForMidi(60));
    await page.getByRole('button', { name: 'Settings' }).click();

    const slider = page.locator('#tempo-factor-slider');
    await slider.focus();
    const tempoBefore = Number(await slider.inputValue());
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(tempoBefore);

    for (const id of ['#sheet-scroll-mode-select', '#shift-mode-select']) {
      const select = page.locator(id);
      await select.focus();
      const before = await select.inputValue();
      await page.keyboard.press('ArrowDown');
      await expect.poll(() => select.inputValue()).not.toBe(before);
    }

    // ArrowRight / ArrowDown on the body shift the one-hand scope; on a control they must not.
    expect(await page.evaluate(() => window.__playrightE2E!.getPhysicalKeyForMidi(60))).toBe(scopeKeyBefore);
  });

  test('typing into a focused select plays no note', async ({ page }) => {
    for (const mode of ['one-hand', 'two-hand'] as const) {
      await ready(page, mode);
      await page.getByRole('button', { name: 'Settings' }).click();
      await page.locator('#sheet-scroll-mode-select').focus();
      const before = await page.evaluate(() => window.__playrightE2E!.getAudioNoteOnCount());

      // One-hand note keys and two-hand finger keys alike.
      for (const key of ['a', 's', 'n', 'i', 'q']) {
        await page.keyboard.press(key);
      }

      expect(await page.evaluate(() => window.__playrightE2E!.getAudioNoteOnCount())).toBe(before);
    }
  });

  test('piano input still plays with nothing focused, and right after clicking a button', async ({ page }) => {
    await ready(page, 'one-hand');
    const count = () => page.evaluate(() => window.__playrightE2E!.getAudioNoteOnCount());

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const start = await count();
    await page.keyboard.press('KeyA');
    await expect.poll(count).toBe(start + 1);

    // A mouse click leaves focus on the button; that must not mute the piano.
    const settings = page.getByRole('button', { name: 'Settings' });
    await settings.click();
    await settings.click();
    await expect(settings).toBeFocused();
    const afterClick = await count();
    await page.keyboard.press('KeyS');
    await expect.poll(count).toBe(afterClick + 1);
  });
});
