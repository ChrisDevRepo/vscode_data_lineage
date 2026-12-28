import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { isIsolatedWorkbenchPage, validateGuiSession } from './gui-test-host.mjs';
import { loadTestEnv } from './load-test-env.mjs';

loadTestEnv();

const graphNode = '.react-flow__node-lineageNode';
const named = (frame, name) => frame.getByRole('button', { name, exact: true });

async function openNodeMenu(frame, index) {
  const node = frame.locator(graphNode).nth(index);
  await node.waitFor();
  await node.dispatchEvent('contextmenu', { button: 2, clientX: 400, clientY: 400 });
  const menu = frame.getByRole('menu');
  await menu.waitFor();
  return menu;
}

async function checkClipboard(frame, outcome) {
  await frame.evaluate(() => {
    const clipboard = navigator.clipboard;
    const original = Object.getOwnPropertyDescriptor(clipboard, 'writeText');
    Object.defineProperty(clipboard, 'writeText', { configurable: true, value: () => new Promise((resolve, reject) => {
      window.completeClipboardCopy = mode => mode === 'success' ? resolve() : reject(new Error('Copy denied'));
    }) });
    window.restoreClipboard = () => {
      if (original) Object.defineProperty(clipboard, 'writeText', original);
      else delete clipboard.writeText;
      delete window.completeClipboardCopy;
      delete window.restoreClipboard;
    };
  });
  try {
    const first = await openNodeMenu(frame, 0);
    const firstLabel = await first.getAttribute('aria-label');
    await first.getByRole('menuitem', { name: 'Copy Qualified Name' }).click();
    if (outcome === 'success') {
      await first.press('Escape');
      await first.waitFor({ state: 'hidden' });
    }

    const second = await openNodeMenu(frame, 1);
    const secondLabel = await second.getAttribute('aria-label');
    assert.notEqual(firstLabel, secondLabel, 'the new menu belongs to another object');
    await frame.evaluate(async mode => {
      window.completeClipboardCopy(mode);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, outcome);
    assert.equal(await second.isVisible(), true, `the previous copy ${outcome} leaves the new menu open`);
    assert.equal(await second.getByRole('menuitem', { name: 'Copy Qualified Name' }).isVisible(), true,
      `the previous copy ${outcome} leaves the new menu feedback unchanged`);
  } finally {
    await frame.evaluate(() => window.restoreClipboard());
    const menu = frame.getByRole('menu');
    if (await menu.isVisible()) await menu.press('Escape');
  }
}

async function checkTraceBookmark(workbench, frame) {
  await named(frame, 'Load New Project').click();
  const leave = named(frame, 'Leave');
  if (await leave.isVisible()) await leave.click();
  await frame.getByRole('button', { name: /Create New Project/u }).click();
  await frame.getByRole('button', { name: /Open \.dacpac file/u }).click();
  const picker = workbench.locator('.quick-input-widget input').first();
  await picker.waitFor({ timeout: 15_000 });
  await picker.fill(resolve('assets/demo.dacpac'));
  await picker.press('Enter');
  await named(frame, 'Visualize').click({ timeout: 30_000 });
  await frame.locator(graphNode).first().waitFor({ timeout: 45_000 });

  const before = await frame.locator(graphNode).count();
  assert.ok(before > 1, 'the base graph contains objects outside a zero-level trace');
  const menu = await openNodeMenu(frame, 0);
  await menu.getByRole('menuitem', { name: 'Trace Levels' }).click();
  await frame.getByLabel('Upstream levels', { exact: true }).fill('0');
  await frame.getByLabel('Downstream levels', { exact: true }).fill('0');
  await named(frame, 'Apply').click();
  const trace = frame.locator('.ln-mode-banner--trace');
  await trace.getByRole('button', { name: 'Save as Bookmark' }).click();
  const name = `Trace ${randomUUID()}`;
  await trace.getByPlaceholder('Bookmark name...').fill(name);
  await trace.getByRole('button', { name: 'Save', exact: true }).click();
  await trace.getByRole('button', { name: 'Close', exact: true }).click();
  await trace.waitFor({ state: 'hidden' });
  await frame.waitForFunction(({ selector, count }) => document.querySelectorAll(selector).length === count,
    { selector: graphNode, count: before });
  assert.equal(await named(frame, 'Filter schemas').isEnabled(), true, 'ending a saved trace unlocks filters');

  await named(frame, 'Bookmarks').click();
  await frame.getByText(name, { exact: true }).locator('..').getByRole('button', { name: 'Apply' }).click();
  await frame.locator('.ln-mode-banner--bookmark').getByText(name, { exact: true }).waitFor();
  await frame.waitForFunction(selector => document.querySelectorAll(selector).length === 1, graphNode);
}

const sessionFile = resolve('.vscode-test/gui-host-session.json');
let session;
try {
  session = validateGuiSession(JSON.parse(readFileSync(sessionFile, 'utf8')));
} catch (error) {
  throw new Error(`Start npm run test:gui:host first; its active session marker is required. ${error.message}`);
}
if (process.env.PLAYWRIGHT_CDP_URL) {
  assert.equal(
    process.env.PLAYWRIGHT_CDP_URL,
    session.endpoint,
    'PLAYWRIGHT_CDP_URL must match the isolated GUI test host session.',
  );
}
try {
  process.kill(session.pid, 0);
} catch {
  throw new Error('The isolated GUI test host recorded in the session marker is no longer running.');
}

const browser = await chromium.connectOverCDP(session.endpoint, { timeout: 10_000 });
try {
  const pages = browser.contexts().flatMap((context) => context.pages());
  let workbench;
  for (const page of pages) {
    const title = await page.title().catch(() => '');
    if (isIsolatedWorkbenchPage({ title, url: page.url() }, session, resolve('.vscode-test'))) {
      workbench = page;
      break;
    }
  }
  assert.ok(
    workbench,
    `The CDP endpoint did not expose the isolated ${session.workspaceName} VS Code workbench.`,
  );
  workbench.setDefaultTimeout(15_000);
  await workbench.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 15_000 });
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await workbench.keyboard.press(`${modifier}+Shift+P`);
  const commandInput = workbench.locator('.quick-input-widget input').first();
  await commandInput.waitFor({ state: 'visible', timeout: 10_000 });
  await commandInput.fill('>Data Lineage: Open Demo');
  const commandItem = workbench
    .locator('.quick-input-list .monaco-list-row')
    .filter({ hasText: 'Data Lineage: Open Demo' })
    .first();
  await commandItem.waitFor({ state: 'visible', timeout: 10_000 });
  assert.match(
    (await commandItem.innerText()).replace(/\s+/gu, ' ').trim(),
    /Data Lineage: Open Demo/u,
    'the command palette must offer the Data Lineage: Open Demo command before execution.',
  );
  await commandInput.press('Enter');

  const deadline = Date.now() + 30_000;
  let graph;
  while (Date.now() < deadline && !graph) {
    for (const frame of workbench.frames()) {
      if (await frame.locator('.react-flow__viewport').isVisible().catch(() => false)) {
        graph = frame;
        break;
      }
    }
    if (!graph) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(graph, 'the demo command must render a React Flow graph in the workbench.');
  console.log('PASS: VS Code workbench opened the demo lineage graph through its command palette.');

  let failures = 0;
  for (const [label, check] of [
    ['completed clipboard copy', () => checkClipboard(graph, 'success')],
    ['failed clipboard copy', () => checkClipboard(graph, 'failure')],
    ['saved trace bookmark', () => checkTraceBookmark(workbench, graph)],
  ]) {
    try {
      await check();
      console.log(`PASS: ${label}.`);
    } catch (error) {
      failures++;
      console.error(`FAIL: ${label}: ${error.message}`);
    }
  }
  assert.equal(failures, 0, 'workbench interaction checks must pass');
} finally {
  // For connectOverCDP, Playwright closes its transport; the runner owns the host lifecycle.
  await browser.close();
}
