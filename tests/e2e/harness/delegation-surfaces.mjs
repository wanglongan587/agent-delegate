import assert from 'node:assert/strict';

export async function checkDelegationSurfaces(page, { width, height, draft }) {
  const requests = [];
  const observe = (request) => {
    if (new URL(request.url()).pathname.endsWith('/memo')) requests.push(request.url());
  };
  page.on('request', observe);
  try {
    await page.setViewportSize({ width, height });
    const composer = page.locator('#composer-input');
    await composer.fill(draft);
    await composer.dispatchEvent('keydown', {
      key: '3',
      ctrlKey: true,
      isComposing: true,
      keyCode: 229,
    });
    assert.equal(await page.locator('#assets-view').count(), 0, '输入法组字中不应切换视图');
    await page.keyboard.press('Control+3');
    const surface = page.locator('#assets-view');
    const controls = ['设计、诊断、复核首选', '开发、测试、快修首选'];
    for (const name of controls) {
      const select = surface.getByLabel(name, { exact: true });
      await select.waitFor({ state: 'visible' });
      const rect = await select.boundingBox();
      assert.ok(
        rect && rect.y >= 0 && rect.y + rect.height <= height,
        '首屏应看到 ' + name + ' @ ' + width,
      );
    }
    assert.equal(await surface.locator('#routing-group-editor').count(), 0);
    const advanced = surface.locator('[data-act="advanced-routing"]');
    const rect = await advanced.boundingBox();
    assert.ok(rect && rect.y + rect.height <= height, '首屏应看到调整入口');
    assert.equal(
      await surface.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      true,
      '委派页面横向溢出',
    );
    assert.deepEqual(requests, []);
    await page.keyboard.press('Escape');
    await composer.waitFor({ state: 'visible' });
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
        ),
    );
    assert.equal(
      await composer.evaluate((el) => el === document.activeElement),
      true,
      'Esc 应回到原输入框',
    );
    await page.keyboard.press('Control+4');
    await surface.getByRole('region', { name: '每日整理' }).waitFor({ state: 'visible' });
    assert.equal(await surface.locator('.model-team-setup').count(), 0);
    assert.equal(
      await surface.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      true,
      '记忆页面横向溢出',
    );
    assert.deepEqual(requests, []);
    await page.keyboard.press('Escape');
    await composer.waitFor({ state: 'visible' });
    assert.equal(await composer.inputValue(), draft);
    await page.waitForFunction(() => document.activeElement?.id === 'composer-input', undefined, {
      timeout: 2000,
    });
    if (width <= 1023) {
      await page.locator('#center-header #btn-toggle-sidebar').click();
      await page.locator('#left-sidebar #sidebar-assets').click({ timeout: 3000 });
      await surface.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await composer.waitFor({ state: 'visible' });
      assert.equal(await composer.inputValue(), draft);
    }
  } finally {
    page.off('request', observe);
  }
}
