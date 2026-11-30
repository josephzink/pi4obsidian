// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { App, PluginManifest, ViewState, WorkspaceLeaf } from 'obsidian';
import PiPlugin from '../src/main';
import { ChatView, VIEW_TYPE } from '../src/chat-view';
import { FileSystemAdapter, MarkdownView, installDomHelpers } from './fixtures/obsidian-ui';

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
let workspaceEvents: Map<string, () => void>;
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
  workspaceEvents = new Map();
  app = {
    workspace: {
      on: (name: string, callback: () => void) => { workspaceEvents.set(name, callback); return {}; },
      onLayoutReady: (callback: () => void) => readyCallbacks.push(callback),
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
  await plugin.sessionTabs?.dispose();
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
  const reopening = plugin.openChat();
  await Promise.resolve();
  expect(chat.state.phase).toBe('closing');
  await reopening;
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

function root(): HTMLElement { return leaves[0]!.view!.contentEl; }
function input(): HTMLTextAreaElement { return root().querySelector('.pi-chat-composer textarea')!; }
function draft(value: string): void { input().value = value; input().dispatchEvent(new Event('input', { bubbles: true })); }
function action(text: string): HTMLButtonElement { return Array.from(root().querySelectorAll<HTMLButtonElement>('button')).find((button) => button.textContent === text)!; }
function tabButtons(): HTMLButtonElement[] { return Array.from(root().querySelectorAll('[role=tab]')); }
function selectTab(index: number): void { tabButtons()[index]!.click(); }
async function newTab(): Promise<void> {
  root().querySelector<HTMLButtonElement>('[aria-label="新建会话"]')!.click();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle'));
}
async function boot(): Promise<void> { ready(); await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('idle')); }
async function sendHold(): Promise<void> {
  draft('hold'); action('发送').click();
  await vi.waitFor(() => expect(plugin.chatSession?.state.entries.some((entry) => entry.role === 'tool' && entry.status === 'running')).toBe(true));
  expect(plugin.chatSession?.state.phase).toBe('running');
}

it('#10 首次打开默认选中第一个，每次新建立即选中新标签，点击其他区域不取消选中', async () => {
  await boot();
  const expectSelected = (index: number) => {
    const buttons = tabButtons();
    expect(buttons.filter((button) => button.getAttribute('aria-selected') === 'true')).toEqual([buttons[index]]);
    expect(root().querySelectorAll('.pi-chat-tab.is-active')).toHaveLength(1);
    expect(buttons[index]!.parentElement!.classList.contains('is-active')).toBe(true);
    expect(plugin.sessionTabs!.active!.id).toBe(buttons[index]!.dataset.tab);
  };
  expectSelected(0);
  const outside = document.body.createEl('button', { text: '宿主其他区域' });
  for (let index = 1; index <= 3; index++) {
    root().querySelector<HTMLButtonElement>('[aria-label="新建会话"]')!.click();
    expectSelected(index); // Already selected before Pi finishes connecting.
    await vi.waitFor(() => expect(plugin.chatSession!.state.phase).toBe('idle'));
    draft(`第 ${index} 个新标签的草稿`);
    input().focus(); input().click(); expectSelected(index);
    outside.focus(); outside.click(); expectSelected(index);
  }
  selectTab(0);
  outside.focus(); outside.click(); expectSelected(0);
  await plugin.openChat();
  expectSelected(0);
});

it('#10 两个真实子进程的任务重叠，切换、停止、异常只影响各自标签', async () => {
  await boot();
  const a = plugin.chatSession!;
  await sendHold();
  await newTab();
  const b = plugin.chatSession!;
  await sendHold();
  expect(a.state.phase).toBe('running'); expect(b.state.phase).toBe('running');
  expect(a.state.sessionFile).not.toBe(b.state.sessionFile);
  const pids = (await starts()).map((record) => record.pid as number);
  expect(pids).toHaveLength(2);
  expect(pids.every(alive)).toBe(true);
  expect(new Set((await trace()).filter((record) => record.command === 'prompt').map((record) => record.pid)).size).toBe(2);
  selectTab(0);
  expect(plugin.chatSession).toBe(a);
  expect(action('停止').disabled).toBe(false);
  action('停止').click();
  await vi.waitFor(() => expect(a.state.phase).toBe('idle'));
  expect(b.state.phase).toBe('running');
  await expect(a.send('exit')).rejects.toThrow();
  expect(a.state.phase).toBe('error');
  expect(b.state.phase).toBe('running');
  expect(alive(pids[1]!)).toBe(true);
  selectTab(1);
  expect(root().querySelector('[role=alert]')?.textContent).toBe('');
  expect(action('停止').disabled).toBe(false);
});

it('#10 草稿、附件、模型、effort 和权限独立，设置页快照跟随当前标签', async () => {
  await boot();
  const a = plugin.chatSession!;
  vi.spyOn(app.vault, 'getMarkdownFiles').mockReturnValue([{ path: '甲.md' }, { path: '乙.md' }] as never);
  a.addContextPath('甲.md');
  draft('甲的草稿');
  await a.setModel('fixture', 'reasoning');
  await a.setThinkingLevel('high');
  await a.setPermissionMode('read-only');
  const observed: unknown[] = [];
  const unsubscribe = plugin.subscribeSession(() => observed.push(plugin.chatSession));
  await newTab();
  const b = plugin.chatSession!;
  expect(b.state.permissionMode).toBe('pi-default');
  expect(b.state.models.current?.id).toBe('offline');
  expect(b.state.models.thinkingLevel).toBe('off');
  expect(input().value).toBe(''); expect(b.state.contexts).toEqual([]);
  b.addContextPath('乙.md');
  draft('乙的草稿');
  await b.setPermissionMode('confirm');
  selectTab(0);
  expect(input().value).toBe('甲的草稿');
  expect(root().querySelector('.pi-chat-context')?.textContent).toContain('甲.md');
  expect(root().querySelector('.pi-chat-context')?.textContent).not.toContain('乙.md');
  expect(root().querySelector('.pi-chat-model-name')?.textContent).toBe('思考模型');
  expect(root().querySelector('.pi-chat-model-effort')?.textContent).toBe('high');
  expect(root().querySelector('.pi-chat-permission-value')?.textContent).toBe('只读');
  expect(a.state.permissionMode).toBe('read-only');
  selectTab(1);
  expect(input().value).toBe('乙的草稿');
  expect(root().querySelector('.pi-chat-permission-value')?.textContent).toBe('逐次确认');
  expect(observed).toEqual([b, a, b]);
  unsubscribe();
});

it('#10 后台审批不抢焦点、不代答，两个标签的对话和旧 DOM 事件不会串线', async () => {
  await boot();
  const a = plugin.chatSession!;
  await a.setPermissionMode('confirm');
  await newTab();
  const b = plugin.chatSession!;
  await b.setPermissionMode('confirm');
  const pendingA = a.send('permission-dialog');
  void pendingA.catch(() => {});
  input().focus();
  await vi.waitFor(() => expect(a.state.dialogs).toHaveLength(1));
  expect(a.state.phase).toBe('waiting');
  expect(document.activeElement).toBe(input());
  expect(root().querySelector('.pi-chat-dialog')).toBeNull();
  expect(tabButtons()[0]!.textContent).toContain('待处理交互');
  const pendingB = b.send('permission-dialog');
  void pendingB.catch(() => {});
  await vi.waitFor(() => expect(b.state.dialogs).toHaveLength(1));
  const staleAllowB = action('允许');
  selectTab(0);
  staleAllowB.click();
  expect(a.state.dialogs).toHaveLength(1); expect(b.state.dialogs).toHaveLength(1);
  expect(root().querySelector('.pi-chat-dialog')?.textContent).toContain('ui-parent');
  action('拒绝').click();
  await pendingA;
  expect(a.state.entries.some((entry) => entry.role === 'notice' && entry.text === 'permission:false')).toBe(true);
  expect(b.state.phase).toBe('waiting');
  selectTab(1);
  action('允许').click();
  await pendingB;
  expect(b.state.entries.some((entry) => entry.role === 'notice' && entry.text === 'permission:true')).toBe(true);
});

it('#10 运行标签关闭需要确认，取消/Esc/旧确认不关闭；确认只停止目标且保留历史', async () => {
  await boot();
  const a = plugin.chatSession!;
  await sendHold();
  const file = a.state.sessionFile!;
  const before = await readFile(file, 'utf8');
  await newTab();
  const b = plugin.chatSession!;
  await sendHold();
  const pidA = (await starts())[0]!.pid as number;
  const closeA = () => root().querySelectorAll<HTMLButtonElement>('.pi-chat-tab-close')[0]!.click();
  closeA();
  await vi.waitFor(() => expect(root().querySelector('[role=alertdialog]')).not.toBeNull());
  const staleConfirm = action('停止并关闭');
  action('取消').click(); staleConfirm.click();
  expect(plugin.sessionTabs!.tabs).toHaveLength(2);
  expect(a.state.phase).toBe('running');
  closeA();
  await vi.waitFor(() => expect(root().querySelector('[role=alertdialog]')).not.toBeNull());
  root().querySelector('[role=alertdialog]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(root().querySelector('[role=alertdialog]')).toBeNull();
  expect(a.state.phase).toBe('running');
  closeA();
  await vi.waitFor(() => expect(root().querySelector('[role=alertdialog]')).not.toBeNull());
  action('停止并关闭').click();
  await vi.waitFor(() => expect(plugin.sessionTabs!.tabs).toHaveLength(1));
  expect(alive(pidA)).toBe(false);
  expect(plugin.chatSession).toBe(b); expect(b.state.phase).toBe('running');
  expect(await readFile(file, 'utf8')).toBe(before);
  action('停止').click();
  await vi.waitFor(() => expect(b.state.phase).toBe('idle'));
  root().querySelector<HTMLButtonElement>('.pi-chat-tab-close')!.click();
  await vi.waitFor(() => expect(tabButtons()).toHaveLength(0));
  expect(root().querySelector('[role=alertdialog]')).toBeNull();
  expect(root().querySelector<HTMLElement>('.pi-chat-empty')!.hidden).toBe(false);
  expect(root().querySelector<HTMLElement>('.pi-chat-composer')!.hidden).toBe(true);
  await plugin.openChat(); ready();
  expect(plugin.sessionTabs!.tabs).toHaveLength(0);
  await newTab();
  expect(plugin.sessionTabs!.tabs).toHaveLength(1);
  expect(await starts()).toHaveLength(3);
});

it('#10 自动编辑器选区只进入当前标签，延迟事件不会把旧选区送入新标签', async () => {
  await boot();
  let selected = '甲选区';
  const editor = Object.assign(new MarkdownView(), {
    file: { path: '选区.md' }, getMode: () => 'source',
    editor: { listSelections: () => [{ anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 3 } }], getRange: () => selected },
  });
  vi.spyOn(app.workspace, 'getActiveViewOfType').mockReturnValue(editor as never);
  vi.spyOn(app.vault, 'getMarkdownFiles').mockReturnValue([{ path: '选区.md' }] as never);
  const a = plugin.chatSession!;
  workspaceEvents.get('active-leaf-change')!();
  await vi.waitFor(() => expect(a.state.contexts[0]).toMatchObject({ text: '甲选区' }));
  await newTab();
  const b = plugin.chatSession!;
  expect(b.state.contexts).toEqual([]);
  selected = '乙选区'; workspaceEvents.get('active-leaf-change')!();
  await vi.waitFor(() => expect(b.state.contexts[0]).toMatchObject({ text: '乙选区' }));
  selectTab(0);
  selected = '迟到的甲'; workspaceEvents.get('active-leaf-change')!();
  selectTab(1);
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  expect(b.state.contexts[0]).toMatchObject({ text: '乙选区' });
  expect(a.state.contexts[0]).toMatchObject({ text: '甲选区' });
  selected = '最新乙'; workspaceEvents.get('active-leaf-change')!();
  await vi.waitFor(() => expect(b.state.contexts[0]).toMatchObject({ text: '最新乙' }));
});

it('#10 标签键盘切换清理旧模型/权限弹层、保持各自草稿，后台更新不挪走焦点', async () => {
  await boot();
  const a = plugin.chatSession!;
  draft('甲草稿');
  await newTab(); draft('乙草稿');
  root().querySelector<HTMLButtonElement>('.pi-chat-model-trigger')!.click();
  expect(document.querySelector('.pi-model-card')).not.toBeNull();
  selectTab(0);
  expect(document.querySelector('.pi-model-card')).toBeNull();
  root().querySelector<HTMLButtonElement>('.pi-chat-permissions')!.click();
  expect(document.querySelector('.pi-permission-card')).not.toBeNull();
  tabButtons()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  expect(document.querySelector('.pi-permission-card')).toBeNull();
  expect(input().value).toBe('乙草稿');
  expect(document.activeElement).toBe(tabButtons()[1]);
  await a.refreshModels();
  expect(document.activeElement).toBe(tabButtons()[1]);
  tabButtons()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  expect(input().value).toBe('甲草稿');
  expect(tabButtons()[0]!.getAttribute('aria-selected')).toBe('true');
});

it('#10 禁用插件同时清理运行、隐藏信任和启动中的所有独立连接', async () => {
  await boot();
  await sendHold();
  vi.stubEnv('FAKE_PI_TRUST', 'ask');
  root().querySelector<HTMLButtonElement>('[aria-label="新建会话"]')!.click();
  await vi.waitFor(() => expect(plugin.chatSession?.state.phase).toBe('waiting'));
  vi.stubEnv('FAKE_PI_TRUST', ''); vi.stubEnv('FAKE_PI_SILENT', '1');
  root().querySelector<HTMLButtonElement>('[aria-label="新建会话"]')!.click();
  await vi.waitFor(async () => expect(await starts()).toHaveLength(3));
  const pids = (await starts()).map((record) => record.pid as number);
  expect(pids.every(alive)).toBe(true);
  const sessions = plugin.sessionTabs!.tabs.map((tab) => tab.session);
  plugin.onunload();
  await plugin.sessionTabs!.dispose();
  expect(pids.some(alive)).toBe(false);
  expect(sessions.every((session) => session.state.phase === 'disconnected' && !session.state.dialogs.length)).toBe(true);
  expect((await trace()).some((record) => record.type === 'trust_response' && record.trusted === true)).toBe(false);
  await expect(readFile(join(vault, 'ORPHANED_TASK'))).rejects.toThrow();
});
