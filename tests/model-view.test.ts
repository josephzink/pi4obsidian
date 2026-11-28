// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';

let vault: string;
let chat: ChatSession;
let view: ChatView;
let root: HTMLElement;
async function mount(scenario?: string) {
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  chat = new ChatSession({ vaultPath: vault, bridgePath: fixture, executablePath: fixture,
    env: { PATH: process.env.PATH, HOME: vault, FAKE_PI_MODELS: scenario } });
  const plugin = { acquire: () => chat, release: () => chat.close() } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
}
beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-model-ui-')));
  await mount();
});
afterEach(async () => { await view.onClose(); await rm(vault, { recursive: true, force: true }); document.body.replaceChildren(); });
function selects() { return Array.from(root.querySelectorAll<HTMLSelectElement>('.pi-chat-model-controls select')); }
function button(text: string) { return Array.from(root.querySelectorAll('button')).find((item) => item.textContent === text)!; }
function choose(select: HTMLSelectElement, value: string) { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); }
const key = (provider: string, id: string) => JSON.stringify([provider, id]);

it('模型和等级控件仅展示 Pi 返回项，提供来源标签，等待实际确认才改变选择，忙碌时锁定', async () => {
  const [model, thinking] = selects() as [HTMLSelectElement, HTMLSelectElement];
  expect(model.disabled).toBe(true);
  expect(thinking.disabled).toBe(true);
  button('连接 Pi（默认权限）').click();
  await vi.waitFor(() => expect(model.disabled).toBe(false));
  expect(Array.from(model.options).map((option) => option.textContent)).toEqual([
    '同名模型 · fixture/offline', '思考模型 · fixture/reasoning', '同名模型 · other/offline',
  ]);
  expect(Array.from(thinking.options).map((option) => option.value)).toEqual(['off']);
  expect(thinking.disabled).toBe(true);
  expect(root.querySelector(`label[for="${model.id}"]`)?.textContent).toBe('模型');
  expect(root.querySelector(`label[for="${thinking.id}"]`)?.textContent).toBe('思考等级');
  choose(model, key('fixture', 'reasoning'));
  expect(model.value).toBe(key('fixture', 'offline'));
  expect(model.disabled).toBe(true);
  expect(button('发送').disabled).toBe(true);
  expect(button('新建会话').disabled).toBe(true);
  expect(root.querySelector<HTMLSelectElement>('.pi-chat-permissions select')!.disabled).toBe(true);
  expect(root.querySelector('.pi-chat-model-status')!.textContent).toContain('查询并确认');
  await vi.waitFor(() => expect(model.value).toBe(key('fixture', 'reasoning')));
  expect(thinking.disabled).toBe(false);
  expect(Array.from(thinking.options).map((option) => option.value)).toEqual(['off', 'low', 'high', 'pi-custom-level']);
  choose(thinking, 'pi-custom-level');
  expect(thinking.value).toBe('low');
  await vi.waitFor(() => expect(thinking.value).toBe('pi-custom-level'));
  await chat.send('hold');
  expect(model.disabled).toBe(true);
  expect(thinking.disabled).toBe(true);
  expect(button('刷新模型').disabled).toBe(true);
  await chat.stop();
  choose(model, key('other', 'offline'));
  await vi.waitFor(() => expect(model.value).toBe(key('other', 'offline')));
  expect(thinking.value).toBe('off');
  expect(thinking.disabled).toBe(true);
});

it('Pi 调整等级后展示实际值与说明，不保留乐观 high 标签', async () => {
  await view.onClose();
  await mount('clamp');
  await chat.connect();
  const [model, thinking] = selects() as [HTMLSelectElement, HTMLSelectElement];
  choose(model, key('fixture', 'reasoning'));
  await vi.waitFor(() => expect(thinking.disabled).toBe(false));
  choose(thinking, 'high');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(thinking.value).toBe('low');
  expect(root.querySelector('.pi-chat-model-status')?.textContent).toContain('调整为 low');
});

it.each(['empty', 'unsupported'])('Pi 返回 %s 时展示当前模型和问题，禁止无效选择，仍可刷新', async (scenario) => {
  await view.onClose();
  await mount(scenario);
  await chat.connect();
  const [model, thinking] = selects() as [HTMLSelectElement, HTMLSelectElement];
  expect(model.value).toBe(key('fixture', 'offline'));
  expect(model.options[0]?.textContent).toContain('当前，不在可用列表');
  expect(model.disabled).toBe(true);
  expect(thinking.disabled).toBe(true);
  expect(root.querySelector('.pi-chat-model-status')?.textContent).toMatch(/没有报告可用模型|无法查询/);
  expect(button('刷新模型').disabled).toBe(false);
});

it('实际状态查询失败时明确标注待确认并禁用发送，显式刷新后读取新状态', async () => {
  await view.onClose();
  await mount('state-failure');
  await chat.connect();
  const [model] = selects() as [HTMLSelectElement];
  choose(model, key('fixture', 'reasoning'));
  await vi.waitFor(() => expect(chat.state.models.uncertain).toBe(true));
  expect(model.value).toBe(key('fixture', 'offline'));
  expect(root.querySelector('.pi-chat-model-status')?.textContent).toContain('无法确认 Pi 当前模型状态');
  expect(button('发送').disabled).toBe(true);
  expect(button('刷新模型').disabled).toBe(false);
  button('刷新模型').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(model.value).toBe(key('fixture', 'reasoning'));
  expect(button('发送').disabled).toBe(false);
});

it('模型设置被拒绝后保留实际旧选择和错误提示，不自动提交任务', async () => {
  await view.onClose();
  await mount('reject');
  await chat.connect();
  const [model] = selects() as [HTMLSelectElement];
  choose(model, key('fixture', 'reasoning'));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-error')?.textContent).toContain('Model unavailable'));
  expect(model.value).toBe(key('fixture', 'offline'));
  expect(chat.state.entries).toEqual([]);
});
