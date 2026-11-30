// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';
import type { NoteSelection } from '../src/note-context';
import { PluginPreferences } from '../src/plugin-preferences';
import { tabsFor } from './fixtures/session-tabs';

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
  const tabs = tabsFor(chat);
  const plugin = { acquire: () => tabs, release: () => tabs.dispose(), preferences: new PluginPreferences(undefined, async () => {}) } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
  input = root.querySelector('textarea')!;
});
afterEach(async () => { await view?.onClose(); style?.remove(); vi.restoreAllMocks(); document.body.replaceChildren(); });

it('会话标签为单行圆角样式，关闭按钮居右，标签列表不滚动', () => {
  const bar = root.querySelector<HTMLElement>('.pi-chat-tabs')!;
  const row = bar.querySelector<HTMLElement>('.pi-chat-tab')!;
  const select = row.querySelector<HTMLButtonElement>('[role=tab]')!;
  const close = row.querySelector<HTMLButtonElement>('.pi-chat-tab-close')!;
  const status = row.querySelector<HTMLElement>('.pi-chat-tab-status')!;
  const add = bar.querySelector<HTMLButtonElement>('.pi-chat-new-tab')!;
  const more = bar.querySelector<HTMLButtonElement>('.pi-chat-more-tabs')!;
  expect(row.querySelector('svg, img, .svg-icon')).toBeNull();
  const list = bar.querySelector('[role=tablist]')!;
  expect(getComputedStyle(list).overflow).toBe('clip');
  expect(getComputedStyle(row).height).toBe('28px');
  expect(getComputedStyle(row).borderTopWidth).toBe('0px');
  expect(getComputedStyle(row).borderRadius).toBe('5px');
  expect(getComputedStyle(select).flexDirection).toBe('row');
  expect(select.nextElementSibling).toBe(close);
  expect(getComputedStyle(status).position).toBe('absolute');
  expect(getComputedStyle(status).clipPath).toBe('inset(50%)');
  expect(select.getAttribute('aria-label')).toContain('未连接');
  expect(select.getAttribute('aria-selected')).toBe('true');
  expect(row.classList.contains('is-active')).toBe(true);
  expect(getComputedStyle(row.querySelector('.pi-chat-tab-title')!).textOverflow).toBe('ellipsis');
  expect(more.previousElementSibling).toBe(list);
  expect(add.previousElementSibling).toBe(more);
  expect(more.hidden).toBe(true);
  expect(add.textContent).toBe('+');
  row.dataset.attention = 'true';
  expect(getComputedStyle(status).position).toBe('static');
  expect(getComputedStyle(status).clipPath).toBe('none');
});

function pathCard(): HTMLElement | null { return document.querySelector('.pi-context-path-card'); }
function hoverPath(chip: HTMLElement): string | null | undefined {
  chip.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  return pathCard()?.querySelector('.pi-context-path-value')?.textContent;
}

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
  expect(hoverPath(contexts.querySelector<HTMLElement>('.pi-chat-context-chip')!)).toBe('乙/同名.md');
  expect(contexts.querySelector('[title]')).toBeNull();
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
  expect(hoverPath(contexts.querySelector<HTMLElement>('.pi-chat-context-chip')!)).toBe('甲/同名.md');
  expect(pathCard()?.textContent).toContain('行 2–3');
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
  expect(chips.map(hoverPath)).toEqual([filePath, `${directoryPath}/`, filePath]);
  expect(pathCard()?.textContent).toContain('行 1–2');
  for (const chip of chips) {
    const label = chip.querySelector<HTMLElement>('.pi-chat-chip-source')!;
    expect(getComputedStyle(chip).maxWidth).toBe('min(220px, 100%)');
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
  expect(chips.map(hoverPath)).toEqual(notes);
});

it('聊天框与空白区域没有 tooltip，只有上下文标签显示路径卡片', () => {
  chat.addContextPath(notes[0]!);
  const chip = root.querySelector<HTMLElement>('.pi-chat-context-chip')!;
  expect(root.getAttribute('title')).toBe(''); // Blocks a native title inherited from the host pane.
  expect(input.getAttribute('aria-label')).toBeNull(); // Obsidian may turn aria-label into a generic hover tooltip.
  expect(root.querySelector(`label[for="${input.id}"]`)?.textContent).toBe('任务内容');
  input.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  root.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  expect(pathCard()).toBeNull();
  hoverPath(chip);
  expect(pathCard()).not.toBeNull();
  expect(root.querySelector('.pi-chat-input-area [title], .pi-chat-context [title], .pi-chat-log[title]')).toBeNull();
  chip.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: input }));
  expect(pathCard()).toBeNull();
});

it('路径卡片向上浮出滚动容器，长路径安全换行且横向不越过窗口边缘', () => {
  const path = `资料/${'<img src=x onerror=alert(1)>'.repeat(10)}.md`;
  style.textContent += '\nbody { font-size: 30px; --font-small: 30px; --font-smallest: 24px; }';
  notes.push(path);
  chat.addContextPath(path);
  const chip = root.querySelector<HTMLElement>('.pi-chat-context-chip')!;
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === chip) return { x: 980, y: 480, left: 980, right: 1120, top: 480, bottom: 510, width: 140, height: 30, toJSON: () => ({}) };
    if (this.classList.contains('pi-context-path-card')) return { x: 0, y: 0, left: 0, right: 300, top: 0, bottom: 92, width: 300, height: 92, toJSON: () => ({}) };
    return original.call(this);
  });
  expect(hoverPath(chip)).toBe(path);
  const card = pathCard()!;
  expect(card.parentElement).toBe(document.body);
  expect(card.getAttribute('role')).toBe('tooltip');
  expect(card.querySelector('img')).toBeNull();
  expect(getComputedStyle(card).position).toBe('fixed');
  expect(getComputedStyle(card.querySelector('.pi-context-path-value')!).fontSize).toBe('12px');
  expect(getComputedStyle(card.querySelector('.pi-context-path-heading')!).fontSize).toBe('11px');
  expect(Number.parseFloat(card.style.top)).toBe(388);
  expect(Number.parseFloat(card.style.left)).toBeGreaterThanOrEqual(8);
  expect(Number.parseFloat(card.style.left) + 300).toBeLessThanOrEqual(window.innerWidth - 8);
});

it('可将鼠标移入卡片阅读；移回输入框、Escape、滚动、移除标签和关闭视图均收起卡片', async () => {
  chat.addContextPath(notes[0]!);
  let chip = root.querySelector<HTMLElement>('.pi-chat-context-chip')!;
  hoverPath(chip);
  const card = pathCard()!;
  chip.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: card }));
  expect(pathCard()).toBe(card);
  card.querySelector('.pi-context-path-surface')!.dispatchEvent(new Event('scroll'));
  expect(pathCard()).toBe(card);
  card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: input }));
  expect(pathCard()).toBeNull();
  hoverPath(chip);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(pathCard()).toBeNull();
  hoverPath(chip);
  root.querySelector('.pi-chat-context')!.dispatchEvent(new Event('scroll'));
  expect(pathCard()).toBeNull();
  hoverPath(chip);
  window.dispatchEvent(new Event('resize'));
  expect(pathCard()).toBeNull();
  hoverPath(chip);
  chip.querySelector<HTMLButtonElement>('button')!.click();
  expect(pathCard()).toBeNull();
  chat.addContextPath(notes[1]!);
  chip = root.querySelector<HTMLElement>('.pi-chat-context-chip')!;
  hoverPath(chip);
  await view.onClose();
  expect(pathCard()).toBeNull();
  hoverPath(chip);
  expect(pathCard()).toBeNull();
});

it('键盘聚焦移除按钮也可读取来源，失焦输入框后不显示卡片', () => {
  chat.addContextPath(notes[0]!);
  const remove = root.querySelector<HTMLButtonElement>('.pi-chat-context-chip button')!;
  remove.focus();
  expect(pathCard()?.querySelector('.pi-context-path-value')?.textContent).toBe(notes[0]);
  expect(remove.getAttribute('aria-describedby')).toBe(pathCard()?.id);
  expect(remove.getAttribute('aria-label')).toBeNull();
  input.focus();
  expect(pathCard()).toBeNull();
  expect(remove.hasAttribute('aria-describedby')).toBe(false);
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
