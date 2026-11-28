// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ModelPicker } from '../src/model-picker';
import type { ChatState } from '../src/chat-session';
import { installDomHelpers } from './fixtures/obsidian-ui';

let picker: ModelPicker;
let anchor: HTMLButtonElement;
let state: ChatState;
beforeEach(() => {
  installDomHelpers();
  anchor = document.body.createEl('button', { attr: { type: 'button' } });
  const model = { provider: 'provider', id: 'model', name: 'Model' };
  state = { phase: 'idle', permissionMode: 'pi-default', models: { current: model, available: [model], thinkingLevel: 'low', levels: ['off', 'low', 'high'] }, entries: [], contexts: [], dialogs: [], sessions: [] };
});
afterEach(() => { picker?.destroy(); vi.restoreAllMocks(); document.body.replaceChildren(); });
const actions = () => ({ model: vi.fn(), effort: vi.fn(), refresh: vi.fn() });

it('浮层优先向上并夹在视口内，空间不足时向下；外部滚动关闭', () => {
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(900, 650, 80, 24));
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pi-model-card') ? new DOMRect(0, 0, 360, 300) : original.call(this);
  });
  picker = new ModelPicker(anchor, actions());
  picker.update(state, null);
  anchor.click();
  const card = document.querySelector<HTMLElement>('.pi-model-card')!;
  expect(card.style.left).toBe(`${window.innerWidth - 360 - 8}px`);
  expect(card.style.top).toBe('342px');
  expect(card.style.maxHeight).toBe('480px');
  vi.mocked(anchor.getBoundingClientRect).mockReturnValue(new DOMRect(8, 30, 80, 24));
  window.dispatchEvent(new Event('resize'));
  expect(card.style.top).toBe('62px');
  expect(card.style.left).toBe('8px');
  card.querySelector('.pi-model-card-list')!.dispatchEvent(new Event('scroll', { bubbles: true }));
  expect(document.querySelector('.pi-model-card')).not.toBeNull();
  document.body.dispatchEvent(new Event('scroll', { bubbles: true }));
  expect(document.querySelector('.pi-model-card')).toBeNull();
});

it('模型、provider 与 effort 文本不作为 HTML 执行，节点以 Pi 的离散项为准', () => {
  const hostile = { provider: '<b>provider</b>', id: 'id', name: '<img src=x onerror=alert(1)>' };
  state.models = { current: hostile, available: [hostile], thinkingLevel: 'low', levels: ['low', '<script>level</script>'] };
  const callbacks = actions();
  picker = new ModelPicker(anchor, callbacks);
  picker.update(state, null);
  anchor.click();
  const card = document.querySelector<HTMLElement>('.pi-model-card')!;
  expect(card.textContent).toContain(hostile.provider);
  expect(card.textContent).toContain(hostile.name);
  expect(card.querySelector('img, script, b')).toBeNull();
  card.querySelector<HTMLButtonElement>('[role=option]')!.click();
  expect(callbacks.model).toHaveBeenCalledWith(hostile);
  const nodes = Array.from(card.querySelectorAll<HTMLButtonElement>('.pi-effort-node'));
  expect(nodes.map((node) => node.textContent)).toEqual(['low', '<script>level</script>']);
  nodes[1]!.click();
  expect(callbacks.effort).toHaveBeenCalledWith('<script>level</script>');
  expect(anchor.querySelector('.pi-chat-model-effort')!.textContent).toBe('low');
});

it('使用所属弹出窗口的 body/事件，销毁不残留跨窗口浮层', () => {
  const frame = document.body.createEl('iframe');
  const doc = frame.contentDocument!;
  const win = frame.contentWindow!;
  const foreignPrototype = Object.getPrototypeOf(doc.createElement('div'));
  // Obsidian supplies its DOM helpers to each window. Mirror that host surface.
  const htmlPrototype = Object.getPrototypeOf(foreignPrototype);
  for (const name of ['createEl', 'createDiv', 'createSpan', 'empty', 'addClass']) {
    Object.defineProperty(htmlPrototype, name, { configurable: true, value: (HTMLElement.prototype as unknown as Record<string, unknown>)[name] });
  }
  const foreignAnchor = doc.createElement('button');
  doc.body.append(foreignAnchor);
  picker = new ModelPicker(foreignAnchor, actions());
  picker.update(state, null);
  foreignAnchor.click();
  expect(doc.querySelector('.pi-model-card')?.parentElement).toBe(doc.body);
  expect(document.querySelector('.pi-model-card')).toBeNull();
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(doc.querySelector('.pi-model-card')).not.toBeNull();
  win.dispatchEvent(new Event('blur'));
  expect(doc.querySelector('.pi-model-card')).toBeNull();
  foreignAnchor.click();
  picker.destroy();
  foreignAnchor.click();
  expect(doc.querySelector('.pi-model-card')).toBeNull();
});
