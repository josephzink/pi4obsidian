// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { App, PluginManifest, ViewState, WorkspaceLeaf } from 'obsidian';
import PiPlugin from '../src/main';
import { ChatView, VIEW_TYPE } from '../src/chat-view';
import { FileSystemAdapter, installDomHelpers } from './fixtures/obsidian-ui';

interface HostLeaf {
  app: App;
  state?: ViewState;
  view?: ChatView;
  setViewState: ReturnType<typeof vi.fn<(state: ViewState) => Promise<void>>>;
  detach: ReturnType<typeof vi.fn<() => void>>;
}
let vault: string;
let plugin: PiPlugin;
let app: App;
let leaves: HostLeaf[];
let factory: (leaf: WorkspaceLeaf) => ChatView;
let readyCallbacks: (() => void)[];
let ribbon: () => void;
let command: () => void;
let mountGate: Promise<void> | undefined;
let closeRequests: Promise<void>[];
let collapsed: boolean;
const fixture = resolve('tests/fixtures/fake-pi.mjs');
const manifest = { id: 'pi4obsidian', name: 'Pi for Obsidian', version: '0.1.0', minAppVersion: '1.5.0', description: '', author: '' } as PluginManifest;

async function mount(leaf: HostLeaf): Promise<void> {
  if (leaf.view) return;
  leaf.view = factory(leaf as unknown as WorkspaceLeaf);
  await leaf.view.onOpen();
}
function newLeaf(): HostLeaf {
  const leaf: HostLeaf = {
    app,
    setViewState: vi.fn(async (state: ViewState) => {
      await mountGate;
      leaf.state = state;
      await mount(leaf);
    }),
    detach: vi.fn(() => {
      leaves = leaves.filter((item) => item !== leaf);
      if (leaf.view) { closeRequests.push(leaf.view.onClose()); leaf.view.contentEl.remove(); }
    }),
  };
  leaves.push(leaf);
  return leaf;
}
function ready(): void { for (const callback of readyCallbacks) callback(); }
async function trace(): Promise<Record<string, unknown>[]> {
  try { return (await readFile(join(vault, 'trace.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
async function starts(): Promise<Record<string, unknown>[]> { return (await trace()).filter((record) => record.type === 'start'); }
function retry(): HTMLButtonElement { return leaves[0]!.view!.contentEl.querySelector<HTMLButtonElement>('.pi-chat-header button')!; }
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }

beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi-plugin-startup-')));
  const pluginDir = join(vault, '.obsidian/plugins/pi4obsidian');
  await mkdir(pluginDir, { recursive: true });
  await copyFile(fixture, join(pluginDir, 'pi-bridge.mjs'));
  // The executable is a controlled child, never the user's Pi or credentials.
  vi.stubEnv('HOME', vault);
  vi.stubEnv('PI_CODING_AGENT_DIR', join(vault, 'isolated-agent'));
  vi.stubEnv('FAKE_PI_TRACE', join(vault, 'trace.jsonl'));
  leaves = []; readyCallbacks = []; closeRequests = []; collapsed = true; mountGate = undefined;
  app = {
    workspace: {
      on: () => ({}), onLayoutReady: (callback: () => void) => readyCallbacks.push(callback),
      getLeavesOfType: (type: string) => leaves.filter((leaf) => leaf.state?.type === type),
      getRightLeaf: vi.fn(() => newLeaf()),
      revealLeaf: vi.fn(async (leaf: HostLeaf) => { collapsed = false; await mount(leaf); }),
      getActiveViewOfType: () => undefined, getMostRecentLeaf: () => undefined,
    },
    vault: { adapter: new FileSystemAdapter(vault), configDir: '.obsidian', on: () => ({}), getMarkdownFiles: () => [], getAllLoadedFiles: () => [] },
  } as unknown as App;
  plugin = new PiPlugin(app, manifest);
  vi.spyOn(plugin, 'loadData').mockResolvedValue({ piPath: fixture });
  vi.spyOn(plugin, 'registerView').mockImplementation((_type, create) => { factory = create as typeof factory; });
  vi.spyOn(plugin, 'addRibbonIcon').mockImplementation((_icon, _title, callback) => { ribbon = () => callback(new MouseEvent('click')); return document.createElement('div'); });
  vi.spyOn(plugin, 'addCommand').mockImplementation((item) => { command = () => item.callback!(); return item; });
  await plugin.onload();
});
afterEach(async () => {
  plugin.onunload();
  await plugin.chatSession?.close();
  for (const leaf of [...leaves]) leaf.detach();
  await Promise.all(closeRequests);
  await rm(vault, { recursive: true, force: true });
  vi.unstubAllEnvs(); vi.restoreAllMocks(); document.body.replaceChildren();
});

it('仅工作区就绪后自动连接新空白会话，注册原生右栏图标但不展开、不恢复历史或发送任务', async () => {
  const dir = join(vault, '.pi4obsidian/sessions');
  await mkdir(dir, { recursive: true });
  const history = JSON.stringify({ type: 'session', version: 3, id: 'previous', cwd: vault, timestamp: '2026-01-01T00:00:00.000Z' }) + '\n';
  await writeFile(join(dir, 'previous.jsonl'), history);
  expect(plugin.chatSession).toBeUndefined();
  expect(leaves).toEqual([]);
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  expect(leaves).toHaveLength(1);
  expect(leaves[0]!.setViewState).toHaveBeenCalledWith({ type: VIEW_TYPE, active: false });
  expect(leaves[0]!.view!.getIcon()).toBe('message-square');
  expect(app.workspace.revealLeaf).not.toHaveBeenCalled();
  expect(collapsed).toBe(true);
  expect(plugin.chatSession!.state.entries).toEqual([]);
  expect(plugin.chatSession!.state.permissionMode).toBe('pi-default');
  expect(retry().hidden).toBe(true);
  expect((await starts())[0]!.args).not.toContain('--session');
  expect((await trace()).some((record) => record.command === 'prompt')).toBe(false);
  expect(await readFile(join(dir, 'previous.jsonl'), 'utf8')).toBe(history);
});

it('启动与左侧入口/命令快速并发时只有一个面板和连接；右侧原生入口复用它', async () => {
  let resume!: () => void;
  mountGate = new Promise((resolveGate) => { resume = resolveGate; });
  ready(); ribbon(); command();
  expect(app.workspace.getRightLeaf).toHaveBeenCalledTimes(1);
  resume();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  await plugin.openChat();
  const chat = plugin.chatSession;
  await app.workspace.revealLeaf(leaves[0] as unknown as WorkspaceLeaf);
  ready();
  expect(leaves).toHaveLength(1);
  expect(plugin.chatSession).toBe(chat);
  expect(await starts()).toHaveLength(1);
  expect(collapsed).toBe(false);
});

it('工作区恢复的延迟加载面板也不阻挡自动连接，进入右栏后使用同一会话', async () => {
  const restored = newLeaf();
  restored.state = { type: VIEW_TYPE, state: { previousSession: 'must-not-resume' } };
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  expect(restored.view).toBeUndefined();
  expect(app.workspace.getRightLeaf).not.toHaveBeenCalled();
  expect(app.workspace.revealLeaf).not.toHaveBeenCalled();
  await plugin.openChat();
  expect(restored.view).toBeInstanceOf(ChatView);
  expect(restored.setViewState).not.toHaveBeenCalled();
  expect(await starts()).toHaveLength(1);
  expect(plugin.chatSession!.state.entries).toEqual([]);
});

it('面板尚未加载时的 Vault 信任保留待决定，进入面板后明确拒绝，不隐藏批准', async () => {
  vi.stubEnv('FAKE_PI_TRUST', 'ask');
  const restored = newLeaf();
  restored.state = { type: VIEW_TYPE };
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.dialogs[0]?.source).toBe('trust'));
  expect(collapsed).toBe(true);
  expect(restored.view).toBeUndefined();
  expect((await trace()).filter((record) => record.type === 'trust_response')).toEqual([]);
  await plugin.openChat();
  const root = restored.view!.contentEl;
  expect(root.textContent).toContain('等待 Vault 信任确认');
  expect(root.querySelector('.pi-chat-dialog')?.textContent).toContain('是否信任此 Vault');
  const deny = Array.from(root.querySelectorAll<HTMLButtonElement>('.pi-chat-dialog button')).find((button) => button.textContent === '拒绝')!;
  deny.click();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  expect((await trace()).filter((record) => record.type === 'trust_response')).toEqual([{ type: 'trust_response', trusted: false, remember: false }]);
  expect(await starts()).toHaveLength(1);
});

it('连接失败才显示重试，反复进入面板不自动重启；显式重试仅启动一次', async () => {
  vi.stubEnv('FAKE_PI_EXIT', 'startup');
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('error'));
  expect(retry().hidden).toBe(false);
  await plugin.openChat(); await plugin.openChat(); ready();
  expect(await starts()).toHaveLength(1);
  expect(plugin.chatSession!.state.error).toContain('Pi 已退出');
  vi.stubEnv('FAKE_PI_EXIT', '');
  retry().click(); retry().click();
  expect(retry().hidden).toBe(true);
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  expect(await starts()).toHaveLength(2);
  expect(plugin.chatSession!.state.error).toBeUndefined();
});

it('失败面板关闭再打开仍保留错误，必须显式重试', async () => {
  vi.stubEnv('FAKE_PI_EXIT', 'startup');
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('error'));
  leaves[0]!.detach();
  await Promise.all(closeRequests);
  await plugin.openChat();
  expect(plugin.chatSession!.state.phase).toBe('error');
  expect(retry().hidden).toBe(false);
  expect(await starts()).toHaveLength(1);
});

it('自动连接同样应用并确认插件模型范围、默认模型和 effort，不发送任务', async () => {
  const key = '["fixture","reasoning"]';
  await plugin.preferences.setVisibleModels([key]);
  await plugin.preferences.setDefaultModel(key);
  await plugin.preferences.setDefaultEffort('high');
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  expect(plugin.chatSession!.state.models.current).toMatchObject({ provider: 'fixture', id: 'reasoning' });
  expect(plugin.chatSession!.state.models.thinkingLevel).toBe('high');
  expect((await trace()).some((record) => record.command === 'prompt')).toBe(false);
});

it('运行中的面板关闭后立即重新打开，先停止旧进程，再自动连接一个新的空会话', async () => {
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
  const chat = plugin.chatSession!;
  await chat.send('hold');
  const oldFile = chat.state.sessionFile;
  const pid = (await starts())[0]!.pid as number;
  leaves[0]!.detach();
  expect(chat.state.phase).toBe('closing');
  await plugin.openChat();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(alive(pid)).toBe(false);
  expect(chat.state.sessionFile).not.toBe(oldFile);
  expect(chat.state.entries).toEqual([]);
  expect(await starts()).toHaveLength(2);
  expect((await trace()).filter((record) => record.type === 'shutdown')).toEqual([{ type: 'shutdown', busy: false }]);
});

it('工作区就绪前禁用插件，迟到的启动回调和入口不会创建视图或连接', async () => {
  plugin.onunload();
  ready(); ribbon(); command(); await plugin.openChat();
  expect(plugin.chatSession).toBeUndefined();
  expect(leaves).toEqual([]);
  expect(await starts()).toEqual([]);
});

it('禁用插件关闭尚未就绪的子进程；迟到的视图创建不能留下连接', async () => {
  vi.stubEnv('FAKE_PI_SILENT', '1');
  let resume!: () => void;
  mountGate = new Promise((resolveGate) => { resume = resolveGate; });
  ready();
  await vi.waitFor(async () => expect(await starts()).toHaveLength(1));
  const pid = (await starts())[0]!.pid as number;
  expect(alive(pid)).toBe(true);
  plugin.onunload();
  resume();
  await plugin.chatSession?.close();
  await vi.waitFor(() => expect(leaves).toEqual([]));
  expect(alive(pid)).toBe(false);
  expect(plugin.chatSession?.state.phase).toBe('disconnected');
  expect(app.workspace.revealLeaf).not.toHaveBeenCalled();
  expect(await starts()).toHaveLength(1);
});

it('无需信任的启动在异步准备期间被禁用，不会稍后偷偷创建 Pi 进程', async () => {
  ready();
  plugin.onunload();
  await plugin.chatSession?.close();
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  expect(await starts()).toEqual([]);
  expect(plugin.chatSession?.state.phase).toBe('disconnected');
});

it('隐藏的待决定信任在禁用插件时取消且清理子进程，不能被当作允许', async () => {
  vi.stubEnv('FAKE_PI_TRUST', 'ask');
  ready();
  await vi.waitFor(() => expect(plugin.chatSession?.state.dialogs[0]?.source).toBe('trust'));
  const pid = (await starts())[0]!.pid as number;
  plugin.onunload();
  await plugin.chatSession?.close();
  expect(alive(pid)).toBe(false);
  expect(plugin.chatSession?.state.dialogs).toEqual([]);
  expect((await trace()).some((record) => record.type === 'trust_response' && record.trusted === true)).toBe(false);
});
