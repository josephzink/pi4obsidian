// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NoteMention } from '../src/note-mention';

let input: HTMLTextAreaElement;
let host: HTMLDivElement;
let mention: NoteMention;
let choose = vi.fn<(path: string) => void>();
let error = vi.fn<(error: unknown) => void>();
const paths = ['甲/同名.md', '乙/同名.md', '项目/计划.md', '项目/'];

beforeEach(() => {
  host = document.createElement('div');
  input = document.createElement('textarea');
  host.append(input);
  document.body.append(host);
  choose = vi.fn();
  error = vi.fn();
  mention = new NoteMention(input, host, {
    search: (query) => paths.filter((path) => query.trim().split(/\s+/).every((part) => path.includes(part))),
    choose, error,
  });
  input.focus();
});
afterEach(() => { mention.destroy(); document.body.replaceChildren(); });

function type(value: string, caret = value.length): void {
  input.value = value;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
}
function key(key: string, extra: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra });
  input.dispatchEvent(event);
  return event;
}
function options(): HTMLElement[] { return Array.from(host.querySelectorAll<HTMLElement>('[role=option]')); }

it('@ 在输入框旁打开弹层，继续输入筛选，同名显示路径，键盘选中后只移除 @ 查询', () => {
  type('比较 @同名 后面的任务', '比较 @同名'.length);
  expect(input.getAttribute('aria-expanded')).toBe('true');
  expect(options().map((el) => el.textContent)).toEqual(paths.slice(0, 2));
  expect(document.activeElement).toBe(input);
  key('ArrowDown');
  expect(options()[1]?.getAttribute('aria-selected')).toBe('true');
  expect(key('Enter').defaultPrevented).toBe(true);
  expect(choose).toHaveBeenCalledWith(paths[1]);
  expect(input.value).toBe('比较  后面的任务');
  expect(input.selectionStart).toBe(3);
  expect(input.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(input);
  expect(error).not.toHaveBeenCalled();
});

it('实时过滤与无匹配提示；鼠标选择返回输入框，保留普通任务', () => {
  type('任务 @不存在');
  expect(options()).toHaveLength(0);
  expect(host.textContent).toContain('没有匹配');
  type('任务 @项目/计划');
  expect(options()).toHaveLength(1);
  options()[0]!.click();
  expect(choose).toHaveBeenCalledWith('项目/计划.md');
  expect(input.value).toBe('任务 ');
  expect(document.activeElement).toBe(input);
});

it('Escape 不删除文本，也不再自动弹出；删除 @ 后重新键入可以再打开', () => {
  type('@同名');
  key('Escape');
  type('@同名甲');
  expect(input.getAttribute('aria-expanded')).toBe('false');
  expect(input.value).toBe('@同名甲');
  type('');
  type('@');
  expect(input.getAttribute('aria-expanded')).toBe('true');
});

it('不把邮箱或输入法组合期间的 Enter 当成笔记选择', () => {
  type('a@b.com');
  expect(options()).toHaveLength(0);
  type('@同名');
  expect(key('Enter', { isComposing: true }).defaultPrevented).toBe(false);
  expect(choose).not.toHaveBeenCalled();
});

it('中文之后可直接 @；输入法完成后才筛选，Tab 可确认或离开空结果', () => {
  type('参考@');
  input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  input.value = '参考@同名';
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  expect(input.getAttribute('aria-expanded')).toBe('false');
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  expect(options()).toHaveLength(2);
  key('Tab');
  expect(input.value).toBe('参考');
  type('@不存在');
  expect(key('Tab').defaultPrevented).toBe(false);
  expect(input.getAttribute('aria-expanded')).toBe('false');
});

it('添加失败保留原始查询；锁定或销毁后不再响应输入', () => {
  choose.mockImplementation(() => { throw new Error('笔记已移动'); });
  type('@同名');
  key('Enter');
  expect(error).toHaveBeenCalledWith(expect.any(Error));
  expect(input.value).toBe('@同名');
  mention.setDisabled(true);
  type('@');
  expect(input.getAttribute('aria-expanded')).toBe('false');
  mention.setDisabled(false);
  mention.destroy();
  type('@项目');
  expect(host.querySelector('[role=listbox]')).toBeNull();
});

it('开始新草稿时清除上次取消状态，不阻止新任务的 @', () => {
  type('@同名');
  key('Escape');
  mention.reset();
  input.value = ''; // The composer clears programmatically on submit.
  type('@项目');
  expect(input.getAttribute('aria-expanded')).toBe('true');
  expect(options().map((option) => option.textContent)).toEqual(['项目/计划.md', '项目/']);
});

it('目录和文件在同一弹层选择；外部点击和失去焦点关闭', () => {
  type('整理 @项目/');
  expect(options().map((option) => option.textContent)).toEqual(['项目/计划.md', '项目/']);
  key('ArrowDown');
  key('Enter');
  expect(choose).toHaveBeenCalledWith('项目/');
  expect(input.value).toBe('整理 ');
  type('整理 @');
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(input.getAttribute('aria-expanded')).toBe('false');
  mention.reset();
  type('整理 @');
  const other = document.createElement('button');
  document.body.append(other);
  other.focus();
  expect(input.getAttribute('aria-expanded')).toBe('false');
});

it('添加按钮从光标处打开选择器并保留已有草稿，筛选后只移除查询', () => {
  type('请对比这些内容。', '请对比'.length);
  mention.open();
  expect(input.value).toBe('请对比这些内容。');
  expect(options().map((option) => option.textContent)).toEqual(paths);
  type('请对比项目/计划这些内容。', '请对比项目/计划'.length);
  expect(options().map((option) => option.textContent)).toEqual(['项目/计划.md']);
  key('Enter');
  expect(choose).toHaveBeenCalledWith('项目/计划.md');
  expect(input.value).toBe('请对比这些内容。');
  mention.open();
  key('Escape');
  expect(input.value).toBe('请对比这些内容。');
  expect(input.getAttribute('aria-expanded')).toBe('false');
});
