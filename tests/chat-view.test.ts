// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { WorkspaceLeaf } from 'obsidian';
import type PiPlugin from '../src/main';
import { ChatView } from '../src/chat-view';
import { ChatSession } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';
import type { SelectionPreview } from '../src/note-context';

let chat: ChatSession;
let view: ChatView;
let active: SelectionPreview | undefined;
let root: HTMLElement;
let input: HTMLTextAreaElement;
beforeEach(async () => {
  installDomHelpers();
  active = undefined;
  chat = new ChatSession({ vaultPath: '/unused-test-vault', bridgePath: '/unused-test-bridge', contextSource: {
    listNotes: () => ['甲/同名.md', '乙/同名.md'],
    activeNote: () => active,
    readNote: async () => { throw new Error('Mount tests must never read or connect to Pi.'); },
  } });
  const plugin = { acquire: () => chat, release: () => chat.close() } as unknown as PiPlugin;
  view = new ChatView({ app: {} } as unknown as WorkspaceLeaf, plugin);
  await view.onOpen();
  root = view.contentEl;
  input = root.querySelector('textarea')!;
});
afterEach(async () => { await view.onClose(); document.body.replaceChildren(); });

it('输入 @ 后保持输入焦点；选中的文件标签在输入框顶部，可直接移除', () => {
  input.focus();
  input.value = '比较 @同名';
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new InputEvent('input', { bubbles: true }));
  expect(input.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(input);
  root.querySelector<HTMLButtonElement>('[role=option]')!.click();
  const contexts = root.querySelector<HTMLElement>('.pi-chat-context')!;
  expect(contexts.textContent).toContain('乙/同名.md');
  expect(contexts.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(input.value).toBe('比较 ');
  contexts.querySelector<HTMLButtonElement>('button')!.click();
  expect(chat.state.contexts).toEqual([]);
  expect(contexts.children.length).toBe(0);
});

it('编辑器选区自动显示在会话内，明确区分预览与已附加材料，确认后保留原文', () => {
  active = { path: '甲/同名.md', selections: [{ lines: '2–3', text: '<script>不执行</script>\n原文' }] };
  chat.refreshSelectionPreview();
  const preview = root.querySelector<HTMLElement>('.pi-chat-selection-preview')!;
  expect(preview.textContent).toContain('尚未附加');
  expect(preview.querySelector('pre')?.textContent).toBe(active.selections[0]!.text);
  expect(preview.querySelector('script')).toBeNull();
  expect(chat.state.contexts).toEqual([]);
  Array.from(preview.querySelectorAll('button')).find((button) => button.textContent === '加入本次任务')!.click();
  expect(preview.children.length).toBe(0);
  expect(root.querySelector('.pi-chat-context')?.textContent).toContain('选区（行 2–3）');
  expect(chat.state.contexts).toEqual([expect.objectContaining({ kind: 'selection', text: active.selections[0]!.text })]);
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
