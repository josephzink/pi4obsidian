// Optional CDP check without an added browser/driver dependency. Uses an isolated Chrome profile
// and a loopback-only fixture, never the user's Obsidian/Vault or browser profile.
import { build } from 'esbuild';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const chrome = process.env.CHROME_PATH ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium');
await access(chrome).catch(() => { throw new Error('Set CHROME_PATH to an installed Chrome/Chromium executable. No browser is downloaded.'); });
const artifacts = process.env.PI4OBSIDIAN_BROWSER_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'pi4obsidian-model-picker-'));
await mkdir(artifacts, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), 'pi4obsidian-browser-profile-'));
console.log(`Browser fixture artifacts: ${artifacts}`);
const css = await readFile(new URL('../../styles.css', import.meta.url), 'utf8');
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./model-picker-fixture.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', platform: 'browser',
  alias: { obsidian: fileURLToPath(new URL('../fixtures/obsidian-ui.ts', import.meta.url)) },
  plugins: [{ name: 'unused-node-imports', setup(builder) {
    // The fixture uses only pure UI exports. Mark unused Node imports as pure so
    // tree shaking can remove them, without replacing any production UI behavior.
    builder.onResolve({ filter: /^node:/ }, ({ path }) => ({ path, external: true, sideEffects: false }));
  } }],
});
const theme = `
body { --background-primary: #202024; --background-secondary: #2b2b30; --background-modifier-border: #50505b; --text-normal: #e6e6ec; --text-muted: #adadbb; --text-error: #ff8080; --interactive-accent: #a38aff; --shadow-s: 0 8px 28px #0005; --font-smallest: 12px; margin: 0; background: #161619; color: var(--text-normal); font: 14px -apple-system, sans-serif; }
body { --background-modifier-hover: #36363c; --text-faint: #858592; }
body[data-theme=light] { --background-primary: #fff; --background-secondary: #f1f1f5; --background-modifier-border: #a9a9b3; --background-modifier-hover: #eee; --text-normal: #24242c; --text-muted: #606070; --text-faint: #b5b5b5; --interactive-accent: #7255d1; background: #e7e7ed; }
* { box-sizing: border-box; }
button, textarea { color: var(--text-normal); font: inherit; }
button { min-width: 44px; padding: 5px 8px; border: 1px solid var(--background-modifier-border); border-radius: 5px; background: var(--background-secondary); }
button:disabled { opacity: .6; }
textarea { width: 100%; background: var(--background-primary); }
/* Representative host range styles must not control the visible track/ticks. */
input[type=range] { width: 130px; height: 18px; margin: 5px; }
input[type=range]::-webkit-slider-runnable-track { height: 5px; background: red; }
input[type=range]::-webkit-slider-thumb { width: 24px; height: 24px; }
.pi4obsidian-chat.browser-fixture { position: absolute; left: 32px; top: 24px; height: 650px; background: var(--background-primary); }
.model-settings-fixture { position: absolute; left: 500px; top: 24px; width: 468px; padding: 16px; background: var(--background-primary); }
.pi4obsidian-chat.tabs-browser-fixture { position: absolute; left: 32px; top: 24px; height: auto; background: var(--background-primary); }
.tabs-browser-fixture:not(.with-history, .with-welcome) > :not(.pi-chat-toolbar),
.tabs-browser-fixture.with-history > :not(.pi-chat-toolbar, .pi-chat-history) { display: none !important; }
.pi4obsidian-chat.tabs-browser-fixture.with-welcome { height: 670px; }
/* Representative host overrides, like a theme that right-aligns selects. */
.model-settings-fixture select { text-align: right; padding: 9px 30px; border: 0; box-shadow: 0 1px 2px #0005; }
.model-settings-fixture input[type=search] { font-size: 12px; border-radius: 2px; }
/* Simulate a host theme adding a visible ring when a plugin control is clicked. */
body :is(button, select, summary, textarea, input):is(:focus, :active) { outline: 3px solid red; box-shadow: 0 0 0 3px red; border-color: red; }
body button:hover, body textarea:focus { background: red; }
body :is(button[role=option], .pi-chat-history-open, .pi-model-preference-option) { background: red !important; }
body :is(button, select, summary, a, label, input) { cursor: default; }
`;
const html = `<!doctype html><meta charset="utf-8"><style>${theme}\n${css}</style><body><script>${bundle.outputFiles[0].text}</script>`;
const server = createServer((request, response) => {
  if (request.url !== '/') { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const child = spawn(chrome, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--disable-component-update', '--use-mock-keychain', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: profile, USERPROFILE: profile, TMPDIR: tmpdir(), SystemRoot: process.env.SystemRoot, DISPLAY: process.env.DISPLAY, LANG: 'en_US.UTF-8' } });
let startupError;
child.on('error', (error) => { startupError = error; });
child.stderr.on('data', () => {});
let socket;
let sequence = 0;
const pending = new Map();
async function until(check, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(30);
  }
  throw new Error('Browser fixture timed out.');
}
function request(method, params = {}, sessionId) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 5_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
try {
  const lines = await until(async () => {
    if (startupError) throw startupError;
    if (child.exitCode !== null) throw new Error('Chrome exited before its isolated debugging endpoint was ready.');
    return readFile(join(profile, 'DevToolsActivePort'), 'utf8').then((text) => text.trim().split('\n')).catch(() => undefined);
  });
  socket = new WebSocket(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', ({ data }) => {
    const record = JSON.parse(String(data));
    const waiting = pending.get(record.id);
    if (!waiting) return;
    pending.delete(record.id); clearTimeout(waiting.timer);
    if (record.error) waiting.reject(new Error(record.error.message)); else waiting.resolve(record.result);
  });
  socket.addEventListener('close', () => {
    for (const waiting of pending.values()) { clearTimeout(waiting.timer); waiting.reject(new Error('Browser closed.')); }
    pending.clear();
  });
  const version = await request('Browser.getVersion');
  const { targetId } = await request('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => request(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await page('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ': ' + result.exceptionDetails.exception?.description);
    return result.result.value;
  };
  await page('Page.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1000, height: 760, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await until(() => evaluate('!!window.pickerFixture'));
  const results = [];
  for (const mode of ['dark', 'light']) {
    await evaluate(`pickerFixture.reset(${JSON.stringify(mode)}); pickerFixture.name('Mini')`);
    const settings = await evaluate(`Array.from(document.querySelectorAll('.pi-model-setting-control'), (el) => {
      const { x, width, height } = el.getBoundingClientRect();
      const css = getComputedStyle(el);
      return { x, width, height, border: css.border, radius: css.borderRadius, font: css.fontSize, align: css.textAlign, inset: css.paddingLeft, background: css.backgroundColor, shadow: css.boxShadow };
    })`);
    assert.equal(settings.length, 3);
    assert.deepEqual(settings[0], settings[2], 'default model and search should have the same size and styling');
    assert.deepEqual(settings[1], settings[2], 'default effort and search should have the same size and styling');
    assert.equal(settings[0].align, 'start');
    assert.match(settings[0].border, /^1px solid /);
    const toolbar = await evaluate(`Array.from(document.querySelectorAll('.browser-fixture .pi-chat-actions :is(button, select)'), (el) => {
      const { top, height } = el.getBoundingClientRect();
      const css = getComputedStyle(el);
      const arrow = el.matches('select') ? el.parentElement : el;
      return { top, height, radius: css.borderRadius, border: css.borderTopWidth, arrow: getComputedStyle(arrow, '::after').content, background: css.backgroundColor };
    })`);
    assert.equal(toolbar.length, 3);
    assert.deepEqual(toolbar[0], toolbar[1], 'permissions and model should have matching dimensions and styling');
    assert.equal(toolbar[0].top, toolbar[2].top);
    assert.equal(toolbar[0].height, toolbar[2].height);
    assert.equal(toolbar[2].border, '0px');
    const checkFocus = (selector) => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.focus();
      const { outlineStyle, boxShadow, borderTopColor } = getComputedStyle(el);
      const focused = el === document.activeElement;
      el.blur();
      return { focused, outlineStyle, boxShadow, borderTopColor };
    })()`);
    for (const selector of ['.pi-chat-model-trigger', '.pi-chat-permissions', '.pi-chat-task-button', '.pi-chat-composer textarea', '.pi-model-default', '.pi-model-search', '.pi-model-preference-provider summary']) {
      const feedback = await checkFocus(selector);
      assert.equal(feedback.focused, true, selector);
      assert.equal(feedback.outlineStyle, 'none', selector);
      assert.equal(feedback.boxShadow, 'none', selector);
      assert.notEqual(feedback.borderTopColor, 'rgb(255, 0, 0)', selector);
    }
    const choices = (selector) => evaluate(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), (el) => {
      const { backgroundColor, cursor } = getComputedStyle(el);
      return { selected: el.matches('[aria-selected=true], [aria-current=true]'), backgroundColor, cursor };
    })`);
    const assertChoices = async (selector) => {
      const rows = await choices(selector);
      assert(rows.some((row) => row.selected), `${selector}: missing selected fixture row`);
      assert(rows.some((row) => !row.selected), `${selector}: missing unselected fixture row`);
      for (const row of rows) {
        assert.equal(row.cursor, 'pointer', selector);
        assert.equal(row.backgroundColor === 'rgba(0, 0, 0, 0)', !row.selected, selector);
        assert.notEqual(row.backgroundColor, 'rgb(255, 0, 0)', selector);
      }
    };
    await assertChoices('.pi-chat-history-open');
    await evaluate('pickerFixture.openNotes()');
    await assertChoices('.pi-note-picker [role=option]');
    await evaluate('pickerFixture.closeNotes()');
    for (const selector of ['.pi-chat-log a', '.pi-chat-log summary', '.pi-chat-task-button', '.pi-model-default', '.pi-model-preference-provider summary', '.pi-model-preference-option', '.pi-model-preference-option input']) {
      assert.equal(await evaluate(`getComputedStyle(document.querySelector('${selector}')).cursor`), 'pointer', selector);
    }
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pi-model-preference-option:has(input:not(:checked))')).backgroundColor`), 'rgba(0, 0, 0, 0)');
    await evaluate(`document.querySelector('.pi-chat-task-button').disabled = true`);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pi-chat-task-button')).cursor`), 'default');
    await evaluate(`document.querySelector('.pi-chat-task-button').disabled = false`);
    const composerFocus = await evaluate(`(() => {
      const composer = document.querySelector('.pi-chat-composer');
      const input = composer.querySelector('textarea');
      const before = getComputedStyle(composer).borderTopColor;
      input.focus();
      const focused = { before, border: getComputedStyle(composer).borderTopColor, background: getComputedStyle(input).backgroundColor };
      input.blur();
      return focused;
    })()`);
    assert.notEqual(composerFocus.border, composerFocus.before);
    assert.equal(composerFocus.background, 'rgba(0, 0, 0, 0)');
    for (const selector of ['.pi-chat-model-trigger', '.pi-chat-permissions']) {
      const normal = await evaluate(`getComputedStyle(document.querySelector('${selector}')).color`);
      const center = await evaluate(`(() => { const { x, y, width, height } = document.querySelector('${selector}').getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`);
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', ...center });
      const hover = await evaluate(`(() => { const { backgroundColor, color } = getComputedStyle(document.querySelector('${selector}')); return { backgroundColor, color }; })()`);
      assert.equal(hover.backgroundColor, 'rgba(0, 0, 0, 0)');
      assert.notEqual(hover.color, normal);
    }
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    const cardStyle = (selector) => evaluate(`(() => {
      const card = document.querySelector('${selector}');
      const { bottom } = card.getBoundingClientRect();
      const { border, borderRadius, boxShadow, backgroundColor, padding } = getComputedStyle(card);
      return { bottom, border, borderRadius, boxShadow, backgroundColor, padding, mounted: card.parentElement === document.body };
    })()`);
    await evaluate('pickerFixture.openPermissions()');
    const permissionCard = await cardStyle('.pi-permission-card');
    assert(permissionCard.mounted);
    await assertChoices('.pi-permission-card [role=option]');
    const unselectedOption = await evaluate(`(() => { const { x, y, width, height } = document.querySelector('.pi-permission-card [aria-selected=false]').getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`);
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', ...unselectedOption });
    assert.equal(await evaluate(`document.querySelector('.pi-permission-card [aria-selected=false]').matches(':hover')`), true);
    await assertChoices('.pi-permission-card [role=option]');
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    await evaluate('pickerFixture.open()');
    await assertChoices('.pi-model-card [role=option]');
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pi-effort-range')).cursor`), 'pointer');
    assert.equal(await evaluate(`!!document.querySelector('.pi-permission-card')`), false);
    assert.deepEqual(await cardStyle('.pi-model-card'), permissionCard, 'permission and model cards share their styling and bottom edge');
    await evaluate('pickerFixture.open()');
    const measure = () => evaluate(`(() => { const anchor = document.querySelector('.pi-chat-model-trigger').getBoundingClientRect(); const actions = document.querySelector('.pi-chat-actions').getBoundingClientRect(); const send = document.querySelector('.pi-chat-actions > button:last-child').getBoundingClientRect(); return { width: anchor.width, right: anchor.right, sendRight: send.right, available: actions.width }; })()`);
    const short = await measure();
    assert(short.width < short.available / 2, 'short model trigger must fit content, not fill the row');
    await evaluate(`pickerFixture.name('A very long model name '.repeat(20))`);
    const long = await measure();
    assert(long.width > short.width, 'model trigger must adapt to the name');
    assert(Math.abs(long.sendRight - short.sendRight) < 1, 'long names must not push Send outside the composer');
    await evaluate(`pickerFixture.width(270)`);
    const narrow = await measure();
    assert(narrow.width < narrow.available, 'narrow composer still reserves room for actions');
    await evaluate(`pickerFixture.width(430); pickerFixture.name('GPT-5.4'); pickerFixture.open()`);
    const geometry = await evaluate(`(() => {
      const slider = document.querySelector('.pi-effort-slider').getBoundingClientRect();
      const range = document.querySelector('.pi-effort-range').getBoundingClientRect();
      const value = document.querySelector('.pi-effort-value').getBoundingClientRect();
      const nodes = [...document.querySelectorAll('.pi-effort-node')].map(node => { const rect = node.getBoundingClientRect(); const css = getComputedStyle(node); return { x: rect.x + rect.width / 2, width: rect.width, height: rect.height, display: css.display, border: css.borderTopWidth, text: node.textContent }; });
      return { x: range.x + 8, span: range.width - 16, y: range.y + range.height / 2, width: slider.width, readoutLeft: value.left, sliderRight: slider.right, nodes, oldLabels: !!document.querySelector('.pi-effort-status, .pi-effort-nodes') };
    })()`);
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.pi-effort-slider')).outlineStyle`), 'none');
    for (const selector of ['.pi-model-card .pi-model-option', '.pi-model-card-header button']) {
      const feedback = await checkFocus(selector);
      assert.equal(feedback.focused, true, selector);
      assert.equal(feedback.outlineStyle, 'none', selector);
      assert.equal(feedback.boxShadow, 'none', selector);
      assert.notEqual(feedback.borderTopColor, 'rgb(255, 0, 0)', selector);
      await evaluate(`if (!document.querySelector('.pi-model-card')) pickerFixture.open()`);
    }
    const levels = await evaluate('pickerFixture.levels');
    assert.equal(geometry.nodes.length, levels.length);
    assert(!geometry.oldLabels, 'no labels/status row under the track');
    assert(geometry.readoutLeft > geometry.sliderRight, 'effort readout must be to the right of the rail');
    geometry.nodes.forEach((node, index) => {
      assert(node.width >= 8 && node.height >= 8 && node.display !== 'none' && node.border === '2px', 'visible independent node element');
      assert.equal(node.text, '');
      assert(Math.abs(node.x - (geometry.x + geometry.span * index / (levels.length - 1))) < 1, 'node must align with its slider stop');
    });
    const initialShot = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, `${mode}-initial.png`), Buffer.from(initialShot.data, 'base64'));
    await writeFile(join(artifacts, `${mode}-geometry.json`), JSON.stringify(geometry));
    const start = geometry.x + geometry.span * levels.indexOf('low') / (levels.length - 1);
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start, y: geometry.y });
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: start, y: geometry.y, button: 'left', buttons: 1, clickCount: 1 });
    for (const [index, level] of levels.entries()) {
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: geometry.x + geometry.span * index / (levels.length - 1), y: geometry.y, buttons: 1 });
      await until(() => evaluate(`document.querySelector('.pi-effort-value').textContent === ${JSON.stringify(level)}`)).catch(async () => {
        throw new Error(`Pointer drag did not reach ${level}: ${JSON.stringify(await evaluate('pickerFixture.events'))}`);
      });
      assert.equal(await evaluate(`document.querySelector('.pi-chat-model-effort').textContent`), 'low', 'preview must not masquerade as effective effort: ' + JSON.stringify(await evaluate('pickerFixture.events')));
      assert.equal(await evaluate('pickerFixture.calls.length'), 0, 'drag must not submit intermediate nodes');
      assert(Math.abs(await evaluate(`document.querySelector('.pi-effort-slider').getBoundingClientRect().width`) - geometry.width) < 1, 'preview labels must not resize the rail');
    }
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: geometry.x + geometry.span, y: geometry.y, button: 'left', buttons: 0, clickCount: 1 });
    await until(() => evaluate(`document.querySelector('.pi-chat-model-effort').textContent === ${JSON.stringify(levels.at(-1))}`));
    assert.deepEqual(await evaluate('pickerFixture.calls'), [levels.at(-1)]);
    const screenshot = await page('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(artifacts, `${mode}.png`), Buffer.from(screenshot.data, 'base64'));
    // Keyboard still uses the native range semantics, independently of pointer snapping.
    await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await until(() => evaluate(`document.querySelector('.pi-effort-value').textContent === ${JSON.stringify(levels.at(-2))}`));
    assert.deepEqual(await evaluate('pickerFixture.calls'), [levels.at(-1), levels.at(-2)]);
    // A track press previews immediately but must wait for release to submit.
    const target = await evaluate(`(() => { const rect = document.querySelector('.pi-effort-range').getBoundingClientRect(); return { x: rect.x + 8, y: rect.y + rect.height / 2 }; })()`);
    await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', buttons: 1, clickCount: 1 });
    assert.equal(await evaluate(`document.querySelector('.pi-effort-value').textContent`), levels[0]);
    assert.equal(await evaluate('pickerFixture.calls.length'), 2);
    await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', buttons: 0, clickCount: 1 });
    assert.deepEqual(await evaluate('pickerFixture.calls'), [levels.at(-1), levels.at(-2), levels[0]]);
    // The actual ChatView tab strip: only its state source is a presentation fixture.
    await evaluate(`tabFixture.show(${JSON.stringify(mode)}).then(() => { tabFixture.width(500); document.activeElement?.blur(); })`);
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    const tabGeometry = await evaluate(`(() => {
      const panel = document.querySelector('.tabs-browser-fixture');
      const bar = panel.querySelector('.pi-chat-tabs');
      const rows = [...bar.querySelectorAll('.pi-chat-tab')].map(row => {
        const select = row.querySelector('[role=tab]'), close = row.querySelector('.pi-chat-tab-close'), status = row.querySelector('.pi-chat-tab-status');
        const rect = row.getBoundingClientRect(), label = select.getBoundingClientRect(), cross = close.getBoundingClientRect(), css = getComputedStyle(row);
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, background: css.backgroundColor, color: css.color, radius: css.borderRadius, border: css.borderTopWidth, direction: getComputedStyle(select).flexDirection, closeLeft: cross.left, labelLeft: label.left, closeOpacity: getComputedStyle(close).opacity, statusClip: getComputedStyle(status).clipPath };
      });
      const add = bar.querySelector('.pi-chat-new-tab').getBoundingClientRect();
      return { rows, add: { left: add.left, right: add.right, width: add.width, height: add.height }, barRight: bar.getBoundingClientRect().right, overflow: getComputedStyle(bar.querySelector('[role=tablist]')).overflow, icons: bar.querySelectorAll('.pi-chat-tab svg, .pi-chat-tab img, .pi-chat-tab .svg-icon').length };
    })()`);
    assert.equal(tabGeometry.icons, 0, 'session tabs have no brand/model icons');
    assert.equal(tabGeometry.overflow, 'clip', 'the one-line strip must not scroll');
    assert.equal(tabGeometry.rows.length, 3);
    for (const row of tabGeometry.rows) {
      assert.equal(row.height, 28); assert.equal(row.width, 128); assert.equal(row.radius, '5px');
      assert.equal(row.border, '0px'); assert.equal(row.direction, 'row');
      assert(row.closeLeft > row.labelLeft, 'close control sits to the right of the title');
      assert.equal(row.closeOpacity, '0'); assert.equal(row.statusClip, 'inset(50%)');
    }
    assert.equal(tabGeometry.rows[0].background, 'rgba(0, 0, 0, 0)');
    assert.notEqual(tabGeometry.rows[2].background, 'rgba(0, 0, 0, 0)');
    assert.notEqual(tabGeometry.rows[0].color, tabGeometry.rows[2].color);
    assert.equal(tabGeometry.add.left - tabGeometry.rows[2].right, 4);
    assert.equal(tabGeometry.add.height, 28); assert.equal(tabGeometry.add.width, 28);
    assert(tabGeometry.add.right <= tabGeometry.barRight);
    const hoverTab = tabGeometry.rows[1];
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverTab.x + 64, y: hoverTab.y + 14 });
    const hoverTabStyle = await evaluate(`(() => { const row = document.querySelectorAll('.tabs-browser-fixture .pi-chat-tab')[1]; return { background: getComputedStyle(row).backgroundColor, opacity: getComputedStyle(row.querySelector('.pi-chat-tab-close')).opacity, left: row.querySelector('[role=tab]').getBoundingClientRect().left }; })()`);
    assert.notEqual(hoverTabStyle.background, 'rgba(0, 0, 0, 0)');
    assert.notEqual(hoverTabStyle.background, 'rgb(255, 0, 0)');
    assert.equal(hoverTabStyle.opacity, '1'); assert.equal(hoverTabStyle.left, hoverTab.labelLeft);
    const tabClip = await evaluate(`(() => { const { x, y, width, height } = document.querySelector('.tabs-browser-fixture').getBoundingClientRect(); return { x, y, width, height, scale: 2 }; })()`);
    const tabShot = await page('Page.captureScreenshot', { format: 'png', clip: tabClip });
    await writeFile(join(artifacts, `${mode}-tabs.png`), Buffer.from(tabShot.data, 'base64'));
    await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
    const focusedTabs = await evaluate(`(() => {
      const tabs = document.querySelectorAll('.tabs-browser-fixture [role=tab]');
      tabs[0].focus();
      const closeVisible = getComputedStyle(tabs[0].parentElement.querySelector('.pi-chat-tab-close')).opacity;
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      return { closeVisible, endSelected: tabs[2].getAttribute('aria-selected'), focused: document.activeElement === tabs[2] };
    })()`);
    assert.deepEqual(focusedTabs, { closeVisible: '1', endSelected: 'true', focused: true });
    const stripSnapshot = () => evaluate(`(() => {
      const panel = document.querySelector('.tabs-browser-fixture');
      const bar = panel.querySelector('.pi-chat-tabs'), list = bar.querySelector('[role=tablist]');
      const tabs = [...list.querySelectorAll('[role=tab]')];
      const selected = tabs.find(tab => tab.getAttribute('aria-selected') === 'true');
      const fits = (el, viewport) => {
        const { left, right } = el.getBoundingClientRect(), bounds = viewport.getBoundingClientRect();
        return left >= bounds.left - 1 && right <= bounds.right + 1;
      };
      const visible = tabs.filter(tab => !tab.parentElement.hidden);
      const add = bar.querySelector('.pi-chat-new-tab'), more = bar.querySelector('.pi-chat-more-tabs');
      const rect = add.getBoundingClientRect();
      return { total: tabs.length, visible: visible.length, index: tabs.indexOf(selected), rowVisible: visible.includes(selected) && fits(selected.parentElement, list), addVisible: fits(add, bar) && add.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)), moreVisible: !more.hidden && fits(more, bar), focused: document.activeElement === selected, scrolls: list.scrollLeft !== 0 || list.scrollWidth > list.clientWidth + 1 };
    })()`);
    const checkStrip = async (total, visible, index, focused) => {
      const snapshot = await stripSnapshot();
      assert.deepEqual(snapshot, { total, visible, index, focused, rowVisible: true, addVisible: true, moreVisible: total > visible, scrolls: false });
      return snapshot;
    };
    const clickTabControl = async (selector, root = '.tabs-browser-fixture') => {
      const position = await evaluate(`(() => {
        const button = document.querySelector(${JSON.stringify(`${root} ${selector}`)});
        const rect = button.getBoundingClientRect();
        const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        if (!button.contains(document.elementFromPoint(point.x, point.y))) throw new Error('Control is clipped');
        return point;
      })()`);
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', ...position, button: 'left', buttons: 1, clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...position, button: 'left', buttons: 0, clickCount: 1 });
    };
    const focusFirstTab = () => evaluate(`(() => {
      const tab = document.querySelector('.tabs-browser-fixture [aria-selected=true][role=tab]');
      tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    })()`);
    const openHistory = async () => {
      await clickTabControl('.pi-chat-session-controls button');
      await clickTabControl('.pi-chat-history-open');
    };
    await evaluate('tabFixture.width(270)');
    await until(async () => (await stripSnapshot()).visible === 1);
    await checkStrip(3, 1, 2, true);
    await focusFirstTab();
    await evaluate(`tabFixture.title('很长的会话标题'.repeat(40)); tabFixture.attention()`);
    await checkStrip(3, 1, 0, true);
    const narrowTabs = await evaluate(`(() => {
      const row = document.querySelector('.tabs-browser-fixture .pi-chat-tab.is-active');
      const title = row.querySelector('.pi-chat-tab-title'), status = row.querySelector('.pi-chat-tab-status');
      return { truncated: title.scrollWidth > title.clientWidth, statusPosition: getComputedStyle(status).position, statusHeight: status.getBoundingClientRect().height, rowHeight: row.getBoundingClientRect().height };
    })()`);
    assert(narrowTabs.truncated);
    assert.equal(narrowTabs.statusPosition, 'static');
    assert(narrowTabs.statusHeight <= narrowTabs.rowHeight, 'pending interaction remains an inline text hint');
    await clickTabControl('.pi-chat-new-tab');
    await checkStrip(4, 1, 3, false);
    await evaluate(`document.querySelector('.tabs-browser-fixture').classList.add('with-history')`);
    await openHistory();
    await checkStrip(5, 1, 4, true);
    const historyId = await evaluate(`document.querySelector('.tabs-browser-fixture [role=tab][aria-selected=true]').dataset.tab`);
    const overflow = '.pi-chat-overflow-card';
    await clickTabControl('.pi-chat-more-tabs');
    assert.equal(await evaluate(`document.querySelectorAll('${overflow} .pi-chat-overflow-row').length`), 4);
    assert.equal(await evaluate(`document.querySelector('.tabs-browser-fixture .pi-chat-more-tabs').dataset.attention`), 'true');
    assert(await evaluate(`document.querySelector('${overflow} .pi-chat-overflow-row').textContent.includes('待处理交互')`));
    await focusFirstTab();
    await clickTabControl('.pi-chat-more-tabs');
    await clickTabControl(`.pi-chat-overflow-select[data-tab="${historyId}"]`, overflow);
    await checkStrip(5, 1, 4, true);
    await focusFirstTab();
    await openHistory();
    const historyRefocus = await checkStrip(5, 1, 4, true);
    await evaluate(`document.querySelector('.tabs-browser-fixture').classList.remove('with-history')`);
    await evaluate('tabFixture.width(500)');
    await until(async () => (await stripSnapshot()).visible === 2);
    await checkStrip(5, 2, 4, true);
    await clickTabControl('.pi-chat-more-tabs');
    await evaluate('tabFixture.width(760)');
    await until(async () => (await stripSnapshot()).visible === 5);
    await checkStrip(5, 5, 4, true);
    assert.equal(await evaluate(`document.querySelector('${overflow}')`), null);
    await evaluate('tabFixture.width(170)');
    await until(async () => (await stripSnapshot()).visible === 1);
    await checkStrip(5, 1, 4, true);
    await clickTabControl('.pi-chat-more-tabs');
    await clickTabControl('.pi-chat-overflow-row:first-child .pi-chat-overflow-close', overflow);
    await checkStrip(4, 1, 3, false);
    assert.equal(await evaluate(`document.querySelectorAll('${overflow} .pi-chat-overflow-row').length`), 3);
    await focusFirstTab();
    await checkStrip(4, 1, 0, true);
    // A real sidebar can already use background-secondary. Persistent selection
    // must still contrast with it and must not depend on hover or keyboard focus.
    await evaluate('tabFixture.singleOnSidebarBackground()');
    const clickAway = async () => {
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10 });
      await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10, button: 'left', buttons: 1, clickCount: 1 });
      await page('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 10, button: 'left', buttons: 0, clickCount: 1 });
    };
    const selectionSnapshot = () => evaluate(`(() => {
      const panel = document.querySelector('.tabs-browser-fixture');
      const tabs = [...panel.querySelectorAll('[role=tab]')];
      const selected = tabs.find(tab => tab.getAttribute('aria-selected') === 'true');
      const row = selected.parentElement;
      return { index: tabs.indexOf(selected), selectedCount: panel.querySelectorAll('.pi-chat-tab.is-active').length, active: row.classList.contains('is-active'), background: getComputedStyle(row).backgroundColor, parentBackground: getComputedStyle(panel).backgroundColor, color: getComputedStyle(row).color, focused: selected === document.activeElement };
    })()`);
    const checkPersistentSelection = async (index) => {
      const immediate = await selectionSnapshot();
      assert.equal(immediate.index, index); assert.equal(immediate.selectedCount, 1); assert(immediate.active);
      await evaluate(`document.querySelectorAll('.tabs-browser-fixture [role=tab]')[${index}].focus()`);
      const focused = await selectionSnapshot();
      assert(focused.focused);
      const center = await evaluate(`(() => { const rect = document.querySelectorAll('.tabs-browser-fixture [role=tab]')[${index}].getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; })()`);
      await page('Input.dispatchMouseEvent', { type: 'mouseMoved', ...center });
      assert.equal((await selectionSnapshot()).background, focused.background);
      await clickAway();
      const blurred = await selectionSnapshot();
      assert.equal(blurred.index, index); assert.equal(blurred.selectedCount, 1); assert(blurred.active);
      assert.equal(blurred.focused, false, 'clicking the host background should really blur the tab');
      assert.equal(blurred.background, focused.background, 'selected fill must survive blur/hover changes unchanged');
      assert.equal(blurred.color, focused.color);
      assert.notEqual(blurred.background, 'rgba(0, 0, 0, 0)');
      assert.notEqual(blurred.background, blurred.parentBackground, 'selection remains visible on a secondary-colored sidebar');
      return blurred;
    };
    await clickAway();
    const tabSelections = [await checkPersistentSelection(0)];
    for (let index = 1; index <= 2; index++) {
      await evaluate(`document.querySelector('.tabs-browser-fixture .pi-chat-new-tab').click()`);
      tabSelections.push(await checkPersistentSelection(index));
    }
    const selectedClip = await evaluate(`(() => { const { x, y, width, height } = document.querySelector('.tabs-browser-fixture').getBoundingClientRect(); return { x, y, width, height, scale: 2 }; })()`);
    const selectedShot = await page('Page.captureScreenshot', { format: 'png', clip: selectedClip });
    await writeFile(join(artifacts, `${mode}-tabs-selected.png`), Buffer.from(selectedShot.data, 'base64'));
    await evaluate('tabFixture.width(300); tabFixture.welcome()');
    const landing = () => evaluate(`(() => {
      const panel = document.querySelector('.tabs-browser-fixture');
      const welcome = panel.querySelector('.pi-chat-welcome'), composer = panel.querySelector('.pi-chat-composer');
      const history = panel.querySelector('.pi-chat-history'), log = panel.querySelector('.pi-chat-log');
      const effort = composer.querySelector('.pi-chat-model-effort');
      return { welcome: !welcome.hidden, history: !history.hidden, log: !log.hidden,
        recentBelow: history.previousElementSibling === composer,
        effortVisible: effort.clientWidth > 0 && effort.scrollWidth <= effort.clientWidth + 1,
        fits: composer.scrollWidth <= composer.clientWidth + 1,
        composerTop: composer.getBoundingClientRect().top };
    })()`);
    const welcome = await landing();
    assert(welcome.welcome && welcome.history && welcome.recentBelow && !welcome.log);
    assert(welcome.effortVisible && welcome.fits);
    await evaluate('tabFixture.width(215)');
    assert((await landing()).fits, 'composer toolbar fits in a very narrow pane');
    await evaluate('tabFixture.width(300); tabFixture.startClosing()');
    assert.deepEqual(await landing(), welcome, 'closing keeps the welcome layout in place');
    await evaluate('tabFixture.welcome(); tabFixture.conversation()');
    const conversation = await landing();
    assert(!conversation.welcome && !conversation.history && conversation.log);
    assert(conversation.composerTop > welcome.composerTop + 150);
    results.push({ theme: mode, adaptiveWidths: { short: short.width, long: long.width, narrow: narrow.width }, nodes: geometry.nodes, tabs: tabGeometry, tabSelections, historyRefocus });
  }
  await writeFile(join(artifacts, 'results.json'), JSON.stringify({ browser: version.product, results }, null, 2));
  console.log(`Browser layout, persistent tab selection, pointer drag and keyboard checks passed in dark/light themes (${version.product}).\nArtifacts: ${artifacts}`);
} finally {
  if (socket?.readyState === WebSocket.OPEN) await request('Browser.close').catch(() => {});
  socket?.close();
  if (child.exitCode === null && child.signalCode === null) {
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(2_000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  await new Promise((resolve) => server.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
