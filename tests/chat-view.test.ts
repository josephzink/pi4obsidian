// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';
import type { NoteSelection } from '../src/note-context';

let chat: ChatSession;
let view: ChatView;
let active: NoteSelection | undefined;
let root: HTMLElement;
let input: HTMLTextAreaElement;
let notes: string[];
let directories: string[];
let style: HTMLStyleElement;
beforeEach(async () => {
  installDomHelpers();
  style = document.createElement('style');
  style.textContent = readFileSync('styles.css', 'utf8');
  document.head.append(style);
  active = undefined;
  notes = ['甲/同名.md', '乙/同名.md'];
  directories = ['甲', '乙'];
  chat = new ChatSession({ vaultPath: '/unused-test-vault', bridgePath: '/unused-test-bridge', contextSource: {
    listNotes: () => notes,
    listDirectories: () => directories,
    checkDirectory: async () => { throw new Error('Mount tests must never read directories.'); },
    activeNote: () => active,
    readNote: async () => { throw new Error('Mount tests must never read or connect to Pi.'); },
  } });
  const plugin = { acquire: () => chat, release: () => chat.close() } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
  input = root.querySelector('textarea')!;
});
afterEach(async () => { await view?.onClose(); style?.remove(); document.body.replaceChildren(); });

it('输入 @ 后保持输入焦点；选中的文件标签在输入框顶部，可直接移除', () => {
  input.focus();
  input.value = '比较 @同名';
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  expect(input.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(input);
  root.querySelector<HTMLButtonElement>('[role=option]')!.click();
  const contexts = root.querySelector<HTMLElement>('.pi-chat-context')!;
  expect(contexts.textContent).toBe('同名.md×');
  expect(contexts.querySelector<HTMLElement>('.pi-chat-context-chip')?.title).toBe('乙/同名.md');
  expect(contexts.querySelector('strong')).toBeNull();
  expect(Array.from(root.querySelectorAll('button')).some((button) => ['@ 笔记', '当前笔记', '加入本次任务'].includes(button.textContent ?? ''))).toBe(false);
  expect(contexts.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(input.value).toBe('比较 ');
  contexts.querySelector<HTMLButtonElement>('button')!.click();
  expect(chat.state.contexts).toEqual([]);
  expect(contexts.children.length).toBe(0);
});

it('编辑器选区自动成为可移除的上下文，无确认按钮，原文作为文本显示', () => {
  active = { path: '甲/同名.md', selections: [{ lines: '2–3', text: '<script>不执行</script>\n原文' }] };
  chat.syncEditorSelection();
  const contexts = root.querySelector<HTMLElement>('.pi-chat-context')!;
  expect(contexts.querySelector('.pi-chat-chip-source')?.textContent).toBe('<script>不执行</script> 原文');
  expect(contexts.querySelector('script')).toBeNull();
  expect(contexts.textContent).not.toContain('甲/同名.md');
  expect(contexts.textContent).not.toContain('选区（行');
  expect(contexts.querySelector<HTMLElement>('.pi-chat-context-chip')?.title).toBe('甲/同名.md · 选区（行 2–3）');
  expect(root.textContent).not.toContain('加入本次任务');
  expect(root.textContent).not.toContain('尚未附加');
  expect(chat.state.contexts).toEqual([expect.objectContaining({ kind: 'selection', text: active.selections[0]!.text })]);
  contexts.querySelector<HTMLButtonElement>('button')!.click();
  chat.syncEditorSelection();
  expect(chat.state.contexts).toEqual([]);
});

it('@ 可选择目录，以单行路径显示而非重复文件名标题', () => {
  input.value = '@甲/';
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  const directory = Array.from(root.querySelectorAll<HTMLButtonElement>('[role=option]')).find((option) => option.textContent === '甲/')!;
  directory.click();
  expect(chat.state.contexts).toEqual([expect.objectContaining({ kind: 'directory', path: '甲' })]);
  expect(root.querySelector('.pi-chat-context')?.textContent).toBe('甲/×');
  expect(input.value).toBe('');
});

it('文件、目录与选区统一限宽并用 CSS 省略，悬停保留完整路径，不截断实际上下文', () => {
  const fileName = `${'很长的文件名称'.repeat(20)}.md`;
  const filePath = `资料/项目/${fileName}`;
  const directoryName = '很长的目录名称'.repeat(20);
  const directoryPath = `资料/${directoryName}`;
  const selectedText = '第一行 🌱\n第二行\t' + '很长的选区内容'.repeat(100);
  notes.push(filePath);
  directories.push(directoryPath);
  chat.addContextPath(filePath);
  chat.addContextPath(`${directoryPath}/`);
  active = { path: filePath, selections: [{ lines: '1–2', text: selectedText }] };
  chat.syncEditorSelection();
  const chips = Array.from(root.querySelectorAll<HTMLElement>('.pi-chat-context-chip'));
  expect(chips.map((chip) => chip.querySelector('.pi-chat-chip-source')?.textContent)).toEqual([
    fileName, `${directoryName}/`, selectedText.replace(/\s+/gu, ' ').trim(),
  ]);
  expect(chips.map((chip) => chip.title)).toEqual([filePath, `${directoryPath}/`, `${filePath} · 选区（行 1–2）`]);
  for (const chip of chips) {
    const label = chip.querySelector<HTMLElement>('.pi-chat-chip-source')!;
    expect(getComputedStyle(chip).maxWidth).toBe('220px');
    expect(getComputedStyle(chip).minWidth).toBe('0');
    expect(getComputedStyle(label).whiteSpace).toBe('nowrap');
    expect(getComputedStyle(label).overflow).toBe('hidden');
    expect(getComputedStyle(label).textOverflow).toBe('ellipsis');
    expect(getComputedStyle(chip.querySelector('button')!).flexShrink).toBe('0');
  }
  expect(chat.state.contexts).toEqual([
    expect.objectContaining({ kind: 'note', path: filePath }),
    expect.objectContaining({ kind: 'directory', path: directoryPath }),
    expect.objectContaining({ kind: 'selection', path: filePath, text: selectedText }),
  ]);
});

it('同名文件标签通过悬停路径区分来源', () => {
  for (const path of notes) chat.addContextPath(path);
  const chips = Array.from(root.querySelectorAll<HTMLElement>('.pi-chat-context-chip'));
  expect(chips.map((chip) => chip.querySelector('.pi-chat-chip-source')?.textContent)).toEqual(['同名.md', '同名.md']);
  expect(chips.map((chip) => chip.title)).toEqual(notes);
});

it('关闭视图时移除弹层监听器，旧输入框不能重新打开文件选择', async () => {
  input.value = '@';
  input.setSelectionRange(1, 1);
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  expect(root.querySelector('[role=listbox]')).not.toBeNull();
  await view.onClose();
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  expect(root.querySelector('[role=listbox]')).toBeNull();
});
