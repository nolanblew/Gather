import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startServer } from '../server/index.js';

// Exercise real authentication, writes, refresh and retry with disposable accounts.
const dataDir = await mkdtemp(join(tmpdir(), 'gather-reconnect-'));
const serve = port => startServer({ host: '127.0.0.1', port, dataDir, authEnv: {}, searchEnv: { SEARCH_PROVIDER: 'fuzzy' }, coverEnv: {} });
let server = await serve(0);
const port = server.address().port;
const base = 'http://127.0.0.1:' + port;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  for (const [width, height] of [[360, 740], [1366, 820]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: width < 500 });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const button = name => page.getByRole('button', { name, exact: true });
    const textbox = name => page.getByRole('textbox', { name, exact: true });
    const dialog = page.getByRole('dialog');
    const username = 'web-reconnect-' + width;
    const password = 'Gather-test-2026';
    const title = 'Weekend packing';
    const item = 'Picnic basket';
    await page.goto(base);
    await button('Create account').click();
    await textbox('Username').fill(username);
    await page.getByLabel(/^Password/).fill(password);
    await page.getByLabel('Confirm password', { exact: true }).fill(password);
    await button('Create account').click();
    await button('New list').first().click();
    await textbox('List name').fill(title);
    await button('Create').click();
    const quick = textbox('Add item');
    await quick.fill(item);
    await quick.press('Enter');
    await button('Edit ' + item).click();
    await button('Add description').click();
    await textbox('Description').fill('Pack for four');
    await button('Add subchecklist').click();
    await textbox('Step 1').fill('Add plates');
    const stepRow = dialog.locator('.subchecklist-editor-rows');
    const rowWidth = (await stepRow.boundingBox()).width;
    const addStep = button('Add step');
    const target = await addStep.boundingBox();
    assert.ok(target.width >= rowWidth - 2, 'Add step should span the outlined row');
    await addStep.click({ position: { x: target.width - 14, y: target.height / 2 } });
    await textbox('Step 2').fill('Pack forks');

    await context.setOffline(true);
    await button('Save').click();
    await dialog.getByRole('alert').filter({ hasText: /offline/i }).waitFor();
    assert.equal(await textbox('Step 1').inputValue(), 'Add plates');
    assert.equal(await textbox('Description').innerText(), 'Pack for four');

    // An independent client edits the same list while the browser is disconnected.
    const session = await fetch(base + '/api/native/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
    }).then(response => response.json());
    const headers = { Authorization: 'Bearer ' + session.accessToken, 'Content-Type': 'application/json' };
    const list = async () => {
      const workspace = await fetch(base + '/api/workspace', { headers }).then(response => response.json());
      return workspace.lists.find(entry => entry.title === title);
    };
    const initial = await list();
    assert.equal(initial.items[0].subitems, undefined);
    const add = await fetch(base + '/api/actions', {
      method: 'POST', headers,
      body: JSON.stringify({ type: 'item.create', payload: { listId: initial.id, text: 'Blanket' } }),
    });
    assert.equal(add.status, 200);
    // A network can be available while a captive portal still blocks Gather.
    await page.route('**/api/workspace', route => route.fulfill({
      status: 401, contentType: 'text/html', body: '<h1>Sign in to Wi-Fi</h1>',
    }), { times: 1 });
    const portal = page.waitForResponse(base + '/api/workspace');
    await context.setOffline(false);
    assert.equal((await portal).status(), 401);
    assert.equal(await textbox('Step 1').inputValue(), 'Add plates');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await dialog.getByRole('alert').filter({ hasText: /offline/i }).waitFor({ state: 'hidden' });
    assert.equal(await textbox('Step 1').inputValue(), 'Add plates');
    assert.equal((await list()).items[0].subitems, undefined, 'Web drafts must wait for explicit Save');
    await button('Save').click();
    await dialog.waitFor({ state: 'hidden' });
    await button('Edit Blanket').waitFor();
    const saved = await list();
    assert.equal(saved.items.length, 2);
    assert.equal(saved.items[0].description[0].runs[0].text, 'Pack for four');
    assert.equal(saved.items[0].subitems[0].text, 'Add plates');
    assert.equal(saved.items[0].subitems[1].text, 'Pack forks');

    // The server commits the write but the browser receives a broken response.
    // A later successful refresh cannot tell us whether to retry it.
    let committedStatus;
    await page.route('**/api/actions', async route => {
      const response = await route.fetch();
      committedStatus = response.status();
      await route.fulfill({ status: 200, json: {} });
    }, { times: 1 });
    await quick.fill('Sunscreen');
    await quick.press('Enter');
    const warning = page.getByRole('alert').filter({ hasText: 'Could not confirm the save' });
    await warning.waitFor();
    assert.equal(committedStatus, 200);
    await button('Edit Sunscreen').waitFor();
    const refresh = page.waitForResponse(base + '/api/workspace');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await refresh;
    assert.ok(await warning.isVisible());
    assert.equal((await list()).items.filter(entry => entry.text === 'Sunscreen').length, 1);

    // Stop the service itself so the worker's network request fails too.
    await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.active);
    await page.reload();
    await button('Edit Blanket').waitFor();
    const listUrl = page.url();
    await new Promise(resolve => server.close(resolve));
    await page.reload();
    const retry = page.getByRole('link', { name: 'Retry Gather' });
    await retry.waitFor();
    const cached = await page.evaluate(async () => {
      const urls = [];
      for (const key of await caches.keys()) {
        const cache = await caches.open(key);
        for (const request of await cache.keys()) urls.push(new URL(request.url).pathname);
      }
      return urls;
    });
    assert.deepEqual(cached, ['/offline.html']);
    server = await serve(port);
    await retry.click();
    await button('Edit Blanket').waitFor();
    assert.equal(page.url(), listUrl);
    assert.deepEqual(errors, []);
    await context.close();
    console.log('Passed web reconnect and editor checks at ' + width + 'px.');
  }
} finally {
  await browser?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(dataDir, { recursive: true, force: true });
}
