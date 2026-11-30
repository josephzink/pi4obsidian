// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { PluginPreferences } from '../src/plugin-preferences';
import { installDomHelpers } from './fixtures/obsidian-ui';
import { tabsFor } from './fixtures/session-tabs';

let vault: string;
let chat: ChatSession;
let view: ChatView;
let root: HTMLElement;
let preferences: PluginPreferences;
let style: HTMLStyleElement;
async function mount(scenario?: string) {
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  preferences = new PluginPreferences(undefined, async () => {});
  chat = new ChatSession({ vaultPath: vault, bridgePath: fixture, executablePath: fixture,
    env: { PATH: process.env.PATH, HOME: vault, FAKE_PI_MODELS: scenario },
    modelPolicy: () => ({ visibleModels: preferences.visibleModels, defaultModel: preferences.defaultModel }) });
  const tabs = tabsFor(chat);
  const plugin = { acquire: () => tabs, release: () => tabs.dispose(), preferences } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
}
beforeEach(async () => {
  installDomHelpers();
  style = document.createElement('style');
  style.textContent = readFileSync('styles.css', 'utf8');
  document.head.append(style);
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-model-ui-')));
  await mount();
});
afterEach(async () => { await view.onClose(); style.remove(); await rm(vault, { recursive: true, force: true }); document.body.replaceChildren(); });
const key = (provider: string, id: string) => JSON.stringify([provider, id]);
function trigger() { return root.querySelector<HTMLButtonElement>('.pi-chat-model-trigger')!; }
function card() { return document.querySelector<HTMLElement>('.pi-model-card'); }
function openCard() { trigger().click(); expect(card()).not.toBeNull(); return card()!; }
function button(text: string) { return [...Array.from(root.querySelectorAll('button')), ...Array.from(card()?.querySelectorAll('button') ?? [])].find((item) => item.textContent === text)!; }
function model(provider: string, id: string) { return Array.from(card()!.querySelectorAll<HTMLButtonElement>('[role=option]')).find((item) => item.dataset.model === key(provider, id))!; }
function range() { return card()!.querySelector<HTMLInputElement>('input[type=range]')!; }
function readout() { return card()!.querySelector<HTMLOutputElement>('.pi-effort-value')!; }
async function settled() { await vi.waitFor(() => expect(chat.state.phase).toBe('idle')); }

it('模型和更小字号 effort 常驻输入框左下角，点击出现按 provider 分组的 card 和底部节点滑块', async () => {
  expect(trigger().disabled).toBe(true);
  await chat.connect();
  expect(root.querySelector('.pi-chat-model-controls')).toBeNull();
  expect(trigger().previousElementSibling).toBe(root.querySelector('.pi-chat-composer .pi-chat-add-context'));
  expect(trigger().nextElementSibling).toBe(root.querySelector('.pi-chat-composer .pi-chat-permissions'));
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('同名模型');
  expect(root.querySelector('.pi-chat-model-effort')?.textContent).toBe('off');
  expect(parseFloat(getComputedStyle(root.querySelector('.pi-chat-model-effort')!).fontSize)).toBeLessThan(parseFloat(getComputedStyle(root.querySelector('.pi-chat-model-name')!).fontSize));
  expect(getComputedStyle(trigger()).flexGrow).toBe('0');
  expect(getComputedStyle(trigger()).flexBasis).toBe('auto');
  expect(getComputedStyle(root.querySelector('.pi-chat-model-effort')!).flexShrink).toBe('0');
  const popup = openCard();
  expect(popup.parentElement).toBe(document.body);
  expect(popup.getAttribute('role')).toBe('dialog');
  expect(trigger().getAttribute('aria-expanded')).toBe('true');
  expect(Array.from(popup.querySelectorAll('.pi-model-provider-name')).map((item) => item.textContent)).toEqual(['fixture', 'other']);
  expect(model('fixture', 'offline').getAttribute('aria-selected')).toBe('true');
  expect(model('other', 'offline').getAttribute('aria-selected')).toBe('false');
  expect(range().disabled).toBe(true);
  expect(popup.querySelector<HTMLElement>('.pi-effort-node')?.dataset.level).toBe('off');
  expect(popup.querySelector('.pi-effort-node')?.textContent).toBe('');
  expect(readout().textContent).toBe('off');
  expect(popup.querySelector('.pi-effort-status')).toBeNull();
  expect(popup.querySelector('.pi-effort-slider')!.compareDocumentPosition(readout()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(popup.querySelector('.pi-model-card-list')!.compareDocumentPosition(popup.querySelector('.pi-model-card-footer')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(popup.querySelector(`label[for="${range().id}"]`)?.textContent).toBe('Effort');
});

it('选择模型后 card 保持打开并刷新真实 effort，拖动只预览，松开才提交，查询期间不乐观切换', async () => {
  await chat.connect();
  openCard();
  model('fixture', 'reasoning').click();
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('同名模型');
  expect(trigger().disabled).toBe(true);
  expect(button('发送').disabled).toBe(true);
  expect(root.querySelector<HTMLButtonElement>('[aria-label="新建会话"]')!.disabled).toBe(false);
  expect(root.querySelector<HTMLButtonElement>('.pi-chat-permissions')!.disabled).toBe(true);
  expect(card()?.textContent).toContain('查询并确认');
  await settled();
  expect(card()).not.toBeNull();
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('思考模型');
  expect(Array.from(card()!.querySelectorAll<HTMLElement>('.pi-effort-node')).map((item) => item.dataset.level)).toEqual(['off', 'low', 'high', 'pi-custom-level']);
  expect(Array.from(card()!.querySelectorAll('.pi-effort-node')).every((item) => !item.textContent)).toBe(true);
  expect(range().disabled).toBe(false);
  const slider = range();
  for (const [index, level] of chat.state.models.levels.entries()) {
    slider.value = String(index);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    expect(readout().textContent).toBe(level);
    expect(chat.state.models.thinkingLevel).toBe('low');
    expect(root.querySelector('.pi-chat-model-effort')?.textContent).toBe('low');
  }
  expect(slider.getAttribute('aria-valuetext')).toContain('松开以应用');
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  expect(root.querySelector('.pi-chat-model-effort')?.textContent).toBe('low');
  await settled();
  expect(root.querySelector('.pi-chat-model-effort')?.textContent).toBe('pi-custom-level');
  expect(range().getAttribute('aria-valuetext')).toBe('pi-custom-level');
  expect(readout().textContent).toBe('pi-custom-level');
  expect(chat.state.entries).toEqual([]);
});

it('Escape 或关闭后迟到的滑块 change 不会提交旧预览，即使已重新打开 card', async () => {
  await chat.connect();
  openCard();
  model('fixture', 'reasoning').click();
  await settled();
  const old = range();
  old.focus();
  old.value = '2';
  old.dispatchEvent(new Event('input', { bubbles: true }));
  old.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  expect(card()).toBeNull();
  old.dispatchEvent(new Event('change', { bubbles: true }));
  expect(chat.state.phase).toBe('idle');
  openCard();
  old.value = '2';
  old.dispatchEvent(new Event('change', { bubbles: true }));
  expect(chat.state.phase).toBe('idle');
  expect(chat.state.models.thinkingLevel).toBe('low');
  expect(range().value).toBe('1');
});

it('Pi 调整 effort 后右侧值和滑块按真实值回显，不保留乐观 high 标签', async () => {
  await view.onClose();
  await mount('clamp');
  await chat.connect();
  openCard();
  model('fixture', 'reasoning').click();
  await settled();
  const slider = range();
  slider.value = '2';
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  expect(readout().textContent).toBe('high');
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  await settled();
  expect(root.querySelector('.pi-chat-model-effort')?.textContent).toBe('low');
  expect(range().value).toBe('1');
  expect(readout().textContent).toBe('low');
  expect(card()?.textContent).toContain('调整为 low');
});

it.each(['empty', 'unsupported'])('Pi 返回 %s 时保留当前模型与错误，card 内仍可刷新，不虚构选项', async (scenario) => {
  await view.onClose();
  await mount(scenario);
  await chat.connect();
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('同名模型');
  openCard();
  expect(card()!.querySelectorAll('[role=option]')).toHaveLength(0);
  expect(range().disabled).toBe(true);
  expect(card()?.textContent).toMatch(/没有报告可用模型|无法查询/);
  expect(button('刷新模型').disabled).toBe(false);
});

it('实际状态查询失败时明确禁发，card 刷新后读取新状态', async () => {
  await view.onClose();
  await mount('state-failure');
  await chat.connect();
  const input = root.querySelector('textarea')!;
  input.value = '需要确认模型才能发送';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  expect(button('发送').disabled).toBe(false);
  openCard();
  model('fixture', 'reasoning').click();
  await settled();
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('同名模型');
  expect(card()?.textContent).toContain('无法确认 Pi 当前模型状态');
  expect(button('发送').disabled).toBe(true);
  expect(button('刷新模型').disabled).toBe(false);
  button('刷新模型').click();
  await settled();
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('思考模型');
  expect(button('发送').disabled).toBe(false);
});

it('模型设置拒绝后仍选中实际旧模型，错误可见，不自动提交任务', async () => {
  await view.onClose();
  await mount('reject');
  await chat.connect();
  openCard();
  model('fixture', 'reasoning').click();
  await settled();
  expect(root.querySelector('.pi-chat-error')?.textContent).toContain('Model unavailable');
  expect(model('fixture', 'offline').getAttribute('aria-selected')).toBe('true');
  expect(chat.state.entries).toEqual([]);
});

it('忙碌时收起并锁定 card，停止后可重开；切换无思考模型后滑块只显示 off', async () => {
  await chat.connect();
  openCard();
  model('fixture', 'reasoning').click();
  await settled();
  await chat.send('hold');
  expect(card()).toBeNull();
  expect(trigger().disabled).toBe(true);
  await chat.stop();
  openCard();
  model('other', 'offline').click();
  await settled();
  expect(root.querySelector('.pi-chat-model-effort')?.textContent).toBe('off');
  expect(range().disabled).toBe(true);
  expect(card()!.querySelectorAll('.pi-effort-node')).toHaveLength(1);
});

it('范围即时过滤 card，不偷偷切换实际模型，但禁发直至显式选择范围内模型', async () => {
  await chat.connect();
  openCard();
  await preferences.setVisibleModels([key('other', 'offline')]);
  expect(card()!.querySelectorAll('[role=option]')).toHaveLength(1);
  expect(model('other', 'offline')).toBeTruthy();
  expect(root.querySelector('.pi-chat-model-name')?.textContent).toBe('同名模型');
  expect(chat.state.models.current?.provider).toBe('fixture');
  expect(card()?.textContent).toContain('未在此列表中');
  expect(button('发送').disabled).toBe(true);
  expect(root.querySelector('[role=alert]')?.textContent).toContain('不在插件设置的范围');
  const composer = root.querySelector('textarea')!;
  composer.value = '保留范围外时的草稿';
  composer.dispatchEvent(new Event('input', { bubbles: true }));
  composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
  expect(composer.value).toBe('保留范围外时的草稿');
  model('other', 'offline').click();
  await settled();
  expect(chat.state.models.current?.provider).toBe('other');
  expect(button('发送').disabled).toBe(false);
  await preferences.setVisibleModels([]);
  expect(card()!.querySelectorAll('[role=option]')).toHaveLength(0);
  expect(card()?.textContent).toContain('设置中勾选');
  expect(button('发送').disabled).toBe(true);
  await preferences.setVisibleModels(null);
  expect(card()!.querySelectorAll('[role=option]')).toHaveLength(3);
  expect(button('发送').disabled).toBe(false);
  expect(chat.state.entries).toEqual([]);
});

it('键盘分组导航、Escape 还焦、点外部和移焦关闭；视图关闭清理浮层与监听器', async () => {
  await chat.connect();
  const anchor = trigger();
  anchor.focus();
  anchor.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(model('fixture', 'offline'));
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(model('other', 'offline'));
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  expect(card()).toBeNull();
  expect(document.activeElement).toBe(anchor);
  openCard();
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(card()).toBeNull();
  openCard();
  root.querySelector<HTMLTextAreaElement>('textarea')!.focus();
  expect(card()).toBeNull();
  openCard();
  await view.onClose();
  expect(card()).toBeNull();
  anchor.click();
  expect(card()).toBeNull();
});
