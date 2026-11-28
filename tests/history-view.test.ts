// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';
import { checkVaultDirectory, readVaultNote, type NoteSelection } from '../src/note-context';
import { PluginPreferences } from '../src/plugin-preferences';
import { tabsFor } from './fixtures/session-tabs';
import type { SessionTabs } from '../src/session-tabs';

let vault: string;
let chat: ChatSession;
let tabs: SessionTabs;
let view: ChatView;
let root: HTMLElement;
let active: NoteSelection | undefined;
let holdNote: Promise<string> | undefined;
beforeEach(async () => {
  installDomHelpers();
  vault = await realpath(await mkdtemp(join(tmpdir(), 'pi4obsidian-history-ui-')));
  const fixture = resolve('tests/fixtures/fake-pi.mjs');
  active = undefined;
  holdNote = undefined;
  const create = () => new ChatSession({ vaultPath: vault, bridgePath: fixture, executablePath: fixture, env: { PATH: process.env.PATH, HOME: vault }, contextSource: {
    listNotes: () => ['资料/PI 测试文章.md'], listDirectories: () => ['资料'], activeNote: () => active,
    readNote: (path, kind) => holdNote ?? readVaultNote(vault, path, kind),
    checkDirectory: (path) => checkVaultDirectory(vault, path),
  } });
  chat = create();
  tabs = tabsFor(chat, create);
  const plugin = { acquire: () => tabs, release: () => tabs.dispose(), preferences: new PluginPreferences(undefined, async () => {}) } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
});
afterEach(async () => { await view?.onClose(); await rm(vault, { recursive: true, force: true }); document.body.replaceChildren(); });
function button(text: string): HTMLButtonElement { return Array.from(root.querySelectorAll('button')).find((item) => item.textContent === text || item.getAttribute('aria-label') === text)!; }
async function historyFile(): Promise<string> {
  const dir = join(vault, '.pi4obsidian', 'sessions');
  await mkdir(dir, { recursive: true });
  const file = join(dir, '历史.jsonl');
  await writeFile(file, [
    { type: 'session', version: 3, id: 'ui-history', cwd: vault, timestamp: '2026-01-01T00:00:00.000Z' },
    { type: 'message', id: 'u', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: '历史任务' } },
    { type: 'message', id: 'a', parentId: 'u', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '历史回复' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  return file;
}

it('会话列表有空态和坏记录提示；点击恢复显示历史，之后可新建独立对话', async () => {
  const panel = root.querySelector<HTMLElement>('.pi-chat-history')!;
  expect(panel.hidden).toBe(true);
  button('会话列表').click();
  await vi.waitFor(() => expect(chat.state.historyLoading).toBe(false));
  expect(panel.textContent).toContain('尚无已保存会话');
  await expect(access(join(vault, '.pi4obsidian'))).rejects.toThrow();
  const file = await historyFile();
  await writeFile(join(vault, '.pi4obsidian', 'sessions', '损坏.jsonl'), 'not JSON');
  button('刷新列表').click();
  await vi.waitFor(() => expect(chat.state.sessions).toHaveLength(2));
  const rows = Array.from(root.querySelectorAll<HTMLButtonElement>('.pi-chat-history-open'));
  const good = rows.find((item) => item.textContent?.includes('历史任务'))!;
  const bad = rows.find((item) => item.textContent?.includes('损坏.jsonl'))!;
  expect(good.disabled).toBe(false);
  expect(bad.disabled).toBe(true);
  expect(panel.textContent).toContain('损坏');
  good.click();
  await vi.waitFor(() => expect(chat.state.sessionFile).toBe(file));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-log')?.textContent).toContain('历史回复'));
  expect(root.querySelector('.pi-chat-log')?.textContent).toContain('历史');
  expect(chat.state.entries.every((item) => item.historical)).toBe(true);
  button('新建会话').click();
  const next = tabs.active!.session;
  await vi.waitFor(() => expect(next.state.phase).toBe('idle'));
  expect(next.state.sessionFile).not.toBe(file);
  expect(chat.state.sessionFile).toBe(file);
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-log')?.textContent).toBe(''));
});

it('文件、目录和选区发送后断开恢复，仍显示任务正文与附加上下文，不把 JSON 协议串渲染为正文', async () => {
  await mkdir(join(vault, '资料'));
  await writeFile(join(vault, '资料/PI 测试文章.md'), 'Hellllllo 🌱\n第二行原文');
  await chat.connect();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const input = root.querySelector<HTMLTextAreaElement>('.pi-chat-composer textarea')!;
  for (const path of ['资料/PI 测试文章.md', '资料/']) {
    input.value = `@${path}`;
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    Array.from(root.querySelectorAll<HTMLButtonElement>('[role=option]')).find((option) => option.textContent === path)!.click();
  }
  active = { path: '资料/PI 测试文章.md', selections: [{ lines: '2', text: '第二行原文' }] };
  chat.syncEditorSelection();
  expect(button('发送').disabled).toBe(true); // 只添加附件不算任务文本。
  input.value = '读一下';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  root.querySelector('form.pi-chat-composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-user')).not.toBeNull());
  const live = root.querySelector('.pi-chat-user')!;
  const body = live.lastElementChild!.textContent;
  const contextMarkup = live.querySelector('details.pi-chat-sent-context')!.innerHTML;
  expect(body?.trim()).toBe('读一下');
  const file = chat.state.sessionFile!;
  const before = await readFile(file, 'utf8');
  button('会话列表').click();
  await vi.waitFor(() => expect(chat.state.sessions).toHaveLength(1));
  await chat.close();
  await vi.waitFor(() => expect(chat.state.phase).toBe('disconnected'));
  root.querySelector<HTMLButtonElement>('.pi-chat-history-open')!.click();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  await vi.waitFor(() => expect(root.querySelector('.pi-chat-user > strong')?.textContent).toContain('历史'));
  const restored = root.querySelector('.pi-chat-user')!;
  expect(restored.lastElementChild!.textContent).toBe(body);
  expect(restored.querySelector('details.pi-chat-sent-context')?.innerHTML).toBe(contextMarkup);
  expect(restored.textContent).not.toContain('用户附加的上下文');
  expect(restored.textContent).not.toContain('"kind"');
  expect(restored.textContent).not.toContain('Hellllllo');
  expect(await readFile(file, 'utf8')).toBe(before);
  expect(chat.state.contexts).toEqual([]);
  await chat.send('继续');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const users = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((row) => row.message?.role === 'user');
  expect(users.at(-1).message.content).toBe('继续');
});

it('运行中禁用新建和恢复，用户点击停止后才重新开放切换', async () => {
  await historyFile();
  button('会话列表').click();
  await vi.waitFor(() => expect(chat.state.sessions).toHaveLength(1));
  await chat.connect();
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  const input = root.querySelector<HTMLTextAreaElement>('.pi-chat-composer textarea')!;
  const action = button('发送');
  expect(action.disabled).toBe(true);
  const draft = (text: string) => { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); };
  draft(' \n ');
  expect(action.disabled).toBe(true);
  draft('hold');
  expect(action.disabled).toBe(false);
  action.click();
  expect(button('停止')).toBe(action);
  expect(action.disabled).toBe(false);
  expect(action.type).toBe('button');
  expect(input.value).toBe('');
  draft('下一条草稿');
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
  expect(chat.state.phase).toBe('running');
  expect(chat.state.entries.filter((entry) => entry.role === 'user')).toHaveLength(1);
  expect(button('新建会话').disabled).toBe(false);
  expect(root.querySelector<HTMLButtonElement>('.pi-chat-history-open')?.disabled).toBe(true);
  expect(root.querySelector('.pi-chat-history-status')?.textContent).toContain('先停止');
  action.click();
  expect(action.textContent).toBe('停止');
  expect(action.disabled).toBe(true);
  expect(action.getAttribute('aria-busy')).toBe('true');
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(button('发送')).toBe(action);
  expect(action.disabled).toBe(false);
  expect(input.value).toBe('下一条草稿');
  draft('');
  expect(action.disabled).toBe(true);
  expect(button('新建会话').disabled).toBe(false);
  expect(root.querySelector<HTMLButtonElement>('.pi-chat-history-open')?.disabled).toBe(false);
});

it('准备上下文时可取消并恢复原草稿；任务正常结束后回到禁用的发送按钮', async () => {
  await chat.connect();
  let resolveNote!: (text: string) => void;
  holdNote = new Promise((resolve) => { resolveNote = resolve; });
  chat.addContextPath('资料/PI 测试文章.md');
  const input = root.querySelector<HTMLTextAreaElement>('.pi-chat-composer textarea')!;
  input.value = '读取附件';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const action = button('发送');
  action.click();
  expect(chat.state.phase).toBe('preparing');
  expect(button('停止')).toBe(action);
  expect(action.disabled).toBe(false);
  action.click();
  resolveNote('笔记');
  await vi.waitFor(() => expect(input.value).toBe('读取附件'));
  expect(button('发送')).toBe(action);
  expect(action.disabled).toBe(false);
  expect(chat.state.entries).toEqual([]);
  expect(chat.state.contexts).toHaveLength(1);
  action.click();
  await vi.waitFor(() => expect(chat.state.entries.some((entry) => entry.role === 'user')));
  await vi.waitFor(() => expect(chat.state.phase).toBe('idle'));
  expect(button('发送')).toBe(action);
  expect(action.disabled).toBe(true);
  expect(input.value).toBe('');
});

it('确认前不显示新权限，忙碌时禁用，恢复会话回到默认', async () => {
  const trigger = root.querySelector<HTMLButtonElement>('.pi-chat-permissions')!;
  const label = () => trigger.querySelector('.pi-chat-permission-value')?.textContent;
  const card = () => document.querySelector('.pi-permission-card');
  expect(button('发送').previousElementSibling).toBe(trigger);
  expect(trigger.querySelector('[role=status]')).toBeNull();
  expect(trigger.disabled).toBe(true);
  expect(label()).toBe('未连接');
  const file = await historyFile();
  await chat.connect();
  await vi.waitFor(() => expect(trigger.disabled).toBe(false));
  trigger.click();
  const options = Array.from(card()!.querySelectorAll<HTMLButtonElement>('[role=option]'));
  expect(options.map((option) => option.textContent)).toEqual(['Pi 默认', '只读', '逐次确认']);
  expect(options[0]?.getAttribute('aria-selected')).toBe('true');
  options[1]!.click();
  expect(card()).toBeNull();
  expect(label()).toBe('Pi 默认');
  expect(trigger.disabled).toBe(true);
  expect(trigger.getAttribute('aria-busy')).toBe('true');
  expect(button('发送').disabled).toBe(true);
  await vi.waitFor(() => expect(label()).toBe('只读'));
  expect(trigger.getAttribute('aria-busy')).toBe('false');
  trigger.click();
  expect(card()?.querySelector('[aria-selected=true]')?.textContent).toBe('只读');
  await chat.send('hold');
  expect(card()).toBeNull();
  expect(trigger.disabled).toBe(true);
  await chat.stop();
  expect(trigger.disabled).toBe(false);
  await chat.restoreSession(file);
  expect(label()).toBe('Pi 默认');
  expect(root.textContent).toContain('不是文件、进程或网络沙箱');
});

it('权限卡片与模型卡片互斥，支持键盘导航、Esc 还焦和外部点击关闭', async () => {
  await chat.connect();
  const permission = root.querySelector<HTMLButtonElement>('.pi-chat-permissions')!;
  const model = root.querySelector<HTMLButtonElement>('.pi-chat-model-trigger')!;
  model.click();
  expect(document.querySelector('.pi-model-card')).not.toBeNull();
  permission.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect(document.querySelector('.pi-model-card')).toBeNull();
  expect(document.activeElement?.textContent).toBe('Pi 默认');
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  expect(document.activeElement?.textContent).toBe('逐次确认');
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(permission);
  expect(permission.getAttribute('aria-expanded')).toBe('false');
  permission.click();
  root.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  expect(document.querySelector('.pi-permission-card')).toBeNull();
});

it('审批界面将完整参数当文本展示，聚焦取消按钮，Esc 发出拒绝而非允许', async () => {
  await chat.connect();
  await chat.setPermissionMode('confirm');
  const sending = chat.send('permission-dialog');
  void sending.catch(() => {});
  await vi.waitFor(() => expect(chat.state.dialogs[0]?.source).toBe('permission'));
  expect(button('停止').disabled).toBe(false);
  const form = root.querySelector<HTMLElement>('.pi-chat-dialog')!;
  expect(form.textContent).toContain('批准工具调用：write');
  expect(form.textContent).toContain('父调用：ui-parent');
  expect(form.textContent).toContain('<script>not executable</script>');
  expect(form.querySelector('script')).toBeNull();
  expect(document.activeElement?.textContent).toBe('取消');
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await sending;
  expect(chat.state.dialogs).toEqual([]);
  expect(root.querySelector('.pi-chat-dialog')).toBeNull();
  expect(chat.state.entries).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'permission:false' })]));
});

it('准备附件失败即使已切到另一标签，也只恢复原标签草稿与错误', async () => {
  await chat.connect();
  let rejectNote!: (error: Error) => void;
  holdNote = new Promise((_resolve, reject) => { rejectNote = reject; });
  chat.addContextPath('资料/PI 测试文章.md');
  const input = root.querySelector<HTMLTextAreaElement>('.pi-chat-composer textarea')!;
  input.value = '甲的原始任务'; input.dispatchEvent(new Event('input', { bubbles: true }));
  button('发送').click();
  expect(chat.state.phase).toBe('preparing');
  button('新建会话').click();
  const b = tabs.active!.session;
  await vi.waitFor(() => expect(b.state.phase).toBe('idle'));
  input.value = '乙的新草稿'; input.dispatchEvent(new Event('input', { bubbles: true }));
  rejectNote(new Error('fixture read failure'));
  await vi.waitFor(() => expect(tabs.tabs[0]!.draft).toBe('甲的原始任务'));
  expect(input.value).toBe('乙的新草稿');
  expect(root.querySelector('[role=alert]')?.textContent).toBe('');
  expect(b.state.entries).toEqual([]);
  root.querySelector<HTMLButtonElement>('[role=tab]')!.click();
  expect(input.value).toBe('甲的原始任务');
  expect(root.querySelector('[role=alert]')?.textContent).toContain('无法读取');
  expect(chat.state.contexts).toHaveLength(1);
  expect(chat.state.entries).toEqual([]);
});

it('并行切片的历史恢复保留唯一写入者约束：拒绝另一标签持有的历史，关闭后才可恢复', async () => {
  const file = await historyFile();
  const before = await readFile(file, 'utf8');
  const a = tabs.active!;
  await tabs.restore(a.id, file);
  button('新建会话').click();
  const b = tabs.active!;
  await vi.waitFor(() => expect(b.session.state.phase).toBe('idle'));
  const original = b.session.state.sessionFile;
  await expect(tabs.restore(b.id, file)).rejects.toThrow('另一个标签');
  expect(b.session.state.sessionFile).toBe(original);
  expect(a.session.state.sessionFile).toBe(file);
  expect(await readFile(file, 'utf8')).toBe(before);
  await tabs.close(a.id);
  await tabs.restore(b.id, file);
  expect(b.session.state.sessionFile).toBe(file);
  expect(await readFile(file, 'utf8')).toBe(before);
});
