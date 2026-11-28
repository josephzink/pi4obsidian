// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ChatSession } from '../src/chat-session';
import { ModelPreferencesPanel } from '../src/model-preferences-panel';
import { PluginPreferences } from '../src/plugin-preferences';
import { installDomHelpers } from './fixtures/obsidian-ui';

let vault: string;
let chat: ChatSession;
let preferences: PluginPreferences;
let panel: ModelPreferencesPanel;
let host: HTMLElement;
let currentSession: ChatSession | undefined;
let sessionListeners: Set<() => void>;
let opened: number;
const key = (provider: string, id: string) => JSON.stringify([provider, id]);
function mount() {
  panel = new ModelPreferencesPanel(host, preferences, {
    session: () => currentSession,
    subscribeSession: (listener) => { sessionListeners.add(listener); return () => sessionListeners.delete(listener); },
    openChat: async () => { opened++; },
  });
}
beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi-model-preferences-ui-')));
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  chat = new ChatSession({ vaultPath: vault, bridgePath: fixture, executablePath: fixture, env: { PATH: process.env.PATH, HOME: vault },
    modelPolicy: () => ({ visibleModels: preferences.visibleModels, defaultModel: preferences.defaultModel, defaultEffort: preferences.defaultEffort }) });
  currentSession = chat;
  sessionListeners = new Set();
  opened = 0;
  preferences = new PluginPreferences({ piPath: '/existing/pi', untouched: true }, (data) => writeFile(join(vault, 'data.json'), JSON.stringify(data)));
  host = document.body.createDiv();
  mount();
});
afterEach(async () => { panel.destroy(); await chat.close(); await rm(vault, { recursive: true, force: true }); document.body.replaceChildren(); });
function button(text: string) { return Array.from(host.querySelectorAll('button')).find((item) => item.textContent === text)!; }
function boxes() { return Array.from(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')); }
function checkbox(provider: string, id: string) { return boxes().find((item) => item.dataset.model === key(provider, id))!; }
function search(query: string) { const input = host.querySelector<HTMLInputElement>('input[type=search]')!; input.value = query; input.dispatchEvent(new Event('input', { bubbles: true })); return input; }
async function saved() { await vi.waitFor(async () => expect(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8')).visibleModels).toEqual(preferences.visibleModels)); }

it('设置页面不启动隐藏 Pi 或默认批准信任，未连接提示先在聊天连接，提供打开聊天入口', async () => {
  expect(chat.state.phase).toBe('disconnected');
  expect(button('刷新可用模型').disabled).toBe(true);
  expect(host.textContent).toContain('设置页不会另启 Pi 会话');
  expect(boxes()).toEqual([]);
  search('测试');
  button('打开 Pi 聊天').click();
  expect(opened).toBe(1);
  expect(chat.state.phase).toBe('disconnected');
  await expect(access(join(vault, '.pi4obsidian'))).rejects.toThrow();
});

it('按 provider 分组多选，搜索过滤模型名称/ID，勾选不会丢失被过滤的其他模型', async () => {
  await chat.connect();
  expect(Array.from(host.querySelectorAll('summary')).map((item) => item.textContent)).toEqual(['fixture', 'other']);
  expect(boxes()).toHaveLength(3);
  expect(boxes().every((item) => item.checked)).toBe(true);
  const input = search('思考');
  expect(boxes()).toHaveLength(1);
  expect(checkbox('fixture', 'reasoning').checked).toBe(true);
  input.focus();
  checkbox('fixture', 'reasoning').click();
  expect(document.activeElement).toBe(input);
  search('');
  expect(checkbox('fixture', 'reasoning').checked).toBe(false);
  expect(checkbox('fixture', 'offline').checked).toBe(true);
  expect(checkbox('other', 'offline').checked).toBe(true);
  search('OTHER OFFLINE');
  expect(boxes()).toHaveLength(1);
  checkbox('other', 'offline').click();
  await saved();
  expect(preferences.visibleModels).toEqual([key('fixture', 'offline')]);
  expect(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8'))).toEqual({ piPath: '/existing/pi', untouched: true, visibleModels: [key('fixture', 'offline')], defaultModel: null });
  expect(chat.state.models.current?.id).toBe('offline');
  expect(chat.state.entries).toEqual([]);
  expect(host.textContent).not.toContain('MODEL_METADATA_MUST_NOT_LEAK');
});

it('暂不可用的选择保留，过滤后调整也不清除；空选择和恢复默认全部均可保存并重新加载', async () => {
  await chat.connect();
  await preferences.setVisibleModels([key('later', 'missing'), key('other', 'offline')]);
  expect(host.textContent).toContain('保留 1 个暂不可用');
  search('fixture one-no-match');
  expect(host.textContent).toContain('没有匹配');
  search('reasoning');
  checkbox('fixture', 'reasoning').click();
  await saved();
  expect(preferences.visibleModels).toContain(key('later', 'missing'));
  expect(preferences.visibleModels).toContain(key('other', 'offline'));
  expect(preferences.visibleModels).toContain(key('fixture', 'reasoning'));
  search('');
  button('清空选择').click();
  await saved();
  expect(boxes().every((item) => !item.checked)).toBe(true);
  panel.destroy();
  preferences = new PluginPreferences(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8')), (data) => writeFile(join(vault, 'data.json'), JSON.stringify(data)));
  mount();
  expect(boxes().every((item) => !item.checked)).toBe(true);
  button('选择全部模型').click();
  await saved();
  expect(preferences.visibleModels).toBeNull();
  expect(boxes().every((item) => item.checked)).toBe(true);
});

it('设置页沿用共享会话，忙碌不可刷新但可调整下次连接设置，断开后快照不冒充实时列表', async () => {
  await chat.connect();
  const file = chat.state.sessionFile;
  await chat.setPermissionMode('read-only');
  await chat.send('hold');
  expect(button('刷新可用模型').disabled).toBe(true);
  checkbox('fixture', 'reasoning').click();
  expect(chat.state.permissionMode).toBe('read-only');
  expect(chat.state.sessionFile).toBe(file);
  expect(chat.state.phase).toBe('running');
  await chat.stop();
  expect(button('刷新可用模型').disabled).toBe(false);
  button('刷新可用模型').click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(chat.state.sessionFile).toBe(file);
  await chat.close();
  expect(button('刷新可用模型').disabled).toBe(true);
  expect(host.textContent).toContain('最后快照');
  expect(boxes()).toHaveLength(3);
});

it('设置页能订阅稍后创建的共享会话，销毁后不会残留订阅或重建 DOM', async () => {
  panel.destroy();
  currentSession = undefined;
  mount();
  expect(boxes()).toEqual([]);
  currentSession = chat;
  for (const listener of sessionListeners) listener();
  await chat.connect();
  expect(boxes()).toHaveLength(3);
  panel.destroy();
  expect(sessionListeners.size).toBe(0);
  await preferences.setVisibleModels([]);
  await chat.refreshModels();
  expect(host.children).toHaveLength(0);
});

it('默认模型仅列勾选项，搜索不改变默认选择，保存重载保留且只在新建时应用', async () => {
  await chat.connect();
  await preferences.setVisibleModels([key('fixture', 'reasoning'), key('other', 'offline')]);
  const select = host.querySelector<HTMLSelectElement>('.pi-model-default')!;
  expect(Array.from(select.options, (option) => [option.value, option.text])).toEqual([
    ['', '自动（仅在所选范围内）'], [key('fixture', 'reasoning'), '思考模型'], [key('other', 'offline'), '同名模型'],
  ]);
  select.value = key('other', 'offline');
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(async () => expect(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8')).defaultModel).toBe(key('other', 'offline')));
  search('reasoning');
  expect(select.value).toBe(key('other', 'offline'));
  expect(select.options).toHaveLength(3);
  expect(chat.state.models.current?.provider).toBe('fixture');
  await chat.newSession();
  expect(chat.state.models.current?.provider).toBe('other');
  panel.destroy();
  preferences = new PluginPreferences(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8')), (data) => writeFile(join(vault, 'data.json'), JSON.stringify(data)));
  mount();
  expect(host.querySelector<HTMLSelectElement>('.pi-model-default')?.value).toBe(key('other', 'offline'));
  checkbox('other', 'offline').click();
  await saved();
  expect(preferences.defaultModel).toBeNull();
  expect(host.querySelector<HTMLSelectElement>('.pi-model-default')?.value).toBe('');
  expect(chat.state.models.current?.provider).toBe('other');
  await chat.newSession();
  expect(chat.state.models.current?.id).toBe('reasoning');
});

it('默认模型、默认 effort 和搜索框在模型列表上方，provider 可独立折叠且搜索后恢复原状态', async () => {
  await chat.connect();
  expect(Array.from(host.querySelectorAll('select, input[type=search], .pi-model-preference-list')).map((el) => el.id.split('-').at(-1) || el.className))
    .toEqual(['default', 'effort', expect.stringMatching(/^\d+$/u), 'pi-model-preference-list']);
  const group = (provider: string) => host.querySelector<HTMLDetailsElement>(`details[data-provider=${provider}]`)!;
  group('fixture').querySelector('summary')!.click();
  expect(group('fixture').open).toBe(false);
  expect(group('other').open).toBe(true);
  checkbox('other', 'offline').click();
  expect(group('fixture').open).toBe(false);
  search('reasoning');
  expect(group('fixture').open).toBe(true);
  expect(group('other')).toBeNull();
  search('');
  expect(group('fixture').open).toBe(false);
  expect(group('other').open).toBe(true);
  group('fixture').querySelector('summary')!.click();
  expect(group('fixture').open).toBe(true);
});

it('默认 effort 使用具体默认模型的 Pi 档位，保存后不改活动会话，搜索和重载不丢设置', async () => {
  await chat.connect();
  const reasoning = key('fixture', 'reasoning');
  const effort = () => host.querySelector<HTMLSelectElement>('select[id$=-effort]')!;
  const options = () => Array.from(effort().options, (option) => option.value);
  expect(effort().disabled).toBe(true);
  await preferences.setDefaultModel(reasoning);
  expect(options()).toEqual(['']);
  expect(effort().disabled).toBe(true);
  expect(chat.state.models.current?.id).toBe('offline');
  await chat.setModel('fixture', 'reasoning');
  await chat.setModel('other', 'offline');
  expect(options()).toEqual(['', 'off', 'low', 'high', 'pi-custom-level']);
  expect(effort().options[0]).toMatchObject({ text: '选择档位', hidden: true, disabled: true });
  expect(button('清除默认档位').hidden).toBe(true);
  effort().value = 'pi-custom-level';
  effort().dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(async () => expect(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8')).defaultEffort).toBe('pi-custom-level'));
  search('other');
  expect(effort().value).toBe('pi-custom-level');
  expect(options()).toEqual(['off', 'low', 'high', 'pi-custom-level']);
  expect(chat.state.models.thinkingLevel).toBe('off');
  panel.destroy();
  preferences = new PluginPreferences(JSON.parse(await readFile(join(vault, 'data.json'), 'utf8')), async () => {});
  mount();
  expect(effort().value).toBe('pi-custom-level');
  await chat.newSession();
  expect(chat.state.models.thinkingLevel).toBe('pi-custom-level');
  expect(button('清除默认档位').hidden).toBe(false);
  button('清除默认档位').click();
  expect(preferences.defaultEffort).toBeUndefined();
  expect(document.activeElement).toBe(effort());
  expect(effort().value).toBe('');
  expect(chat.state.models.thinkingLevel).toBe('pi-custom-level');
  await preferences.setDefaultModel(key('other', 'offline'));
  expect(effort().value).toBe('');
  expect(options()).toEqual(['', 'off']);
});

it('暂不可用的默认明确展示而非静默显示自动，并可显式清除', async () => {
  await chat.connect();
  const missing = key('later', 'missing');
  await preferences.setVisibleModels([missing, key('fixture', 'reasoning')]);
  await preferences.setDefaultModel(missing);
  const select = host.querySelector<HTMLSelectElement>('.pi-model-default')!;
  expect(select.value).toBe(missing);
  expect(select.selectedOptions[0]?.textContent).toContain('暂不可用');
  expect(select.selectedOptions[0]?.disabled).toBe(true);
  select.value = '';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await saved();
  expect(preferences.defaultModel).toBeNull();
});

it('保存失败明确提示，关闭后完成/失败的异步操作不复活设置面板', async () => {
  panel.destroy();
  preferences = new PluginPreferences(undefined, async () => { throw new Error('disk full'); });
  mount();
  await chat.connect();
  checkbox('fixture', 'reasoning').click();
  await vi.waitFor(() => expect(host.querySelector('[role=alert]')?.textContent).toContain('disk full'));
  expect(chat.state.models.current?.id).toBe('offline');
  panel.destroy();
  await expect(preferences.setVisibleModels([])).rejects.toThrow('disk full');
  expect(host.children).toHaveLength(0);
});
