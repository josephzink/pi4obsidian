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
function pointer(target: EventTarget, type: string, x: number, id = 1): void {
  const event = new MouseEvent(type, { clientX: x, button: 0, bubbles: true, cancelable: true });
  Object.defineProperty(event, 'pointerId', { value: id });
  target.dispatchEvent(event);
}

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
  const nodes = Array.from(card.querySelectorAll<HTMLElement>('.pi-effort-node'));
  expect(nodes.map((node) => node.dataset.level)).toEqual(['low', '<script>level</script>']);
  expect(nodes.every((node) => node.textContent === '')).toBe(true);
  const range = card.querySelector<HTMLInputElement>('input[type=range]')!;
  range.value = '1';
  range.dispatchEvent(new Event('input', { bubbles: true }));
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('<script>level</script>');
  expect(card.querySelector('script')).toBeNull();
  range.dispatchEvent(new Event('change', { bubbles: true }));
  expect(callbacks.effort).toHaveBeenCalledWith('<script>level</script>');
  expect(anchor.querySelector('.pi-chat-model-effort')!.textContent).toBe('low');
});

it('Pi 返回的各个节点即时更新右侧读数，预览不提交，Pi 实际状态覆盖预览', () => {
  const levels = ['tiny', 'budgeted', 'deep', 'maxed'];
  state.models.levels = levels;
  state.models.thinkingLevel = 'tiny';
  const callbacks = actions();
  picker = new ModelPicker(anchor, callbacks);
  picker.update(state, null);
  anchor.click();
  const card = document.querySelector<HTMLElement>('.pi-model-card')!;
  const range = card.querySelector<HTMLInputElement>('input[type=range]')!;
  const value = card.querySelector('.pi-effort-value')!;
  expect(card.querySelector('.pi-effort-status, .pi-effort-nodes')).toBeNull();
  const nodes = Array.from(card.querySelectorAll<HTMLElement>('.pi-effort-node'));
  nodes.forEach((node, index) => expect(parseFloat(node.style.left)).toBeCloseTo(index * 100 / 3));
  for (const [index, level] of levels.entries()) {
    range.value = String(index);
    range.dispatchEvent(new Event('input', { bubbles: true }));
    expect(value.textContent).toBe(level);
    expect(nodes[index]?.classList.contains('is-preview')).toBe(true);
    expect(anchor.querySelector('.pi-chat-model-effort')?.textContent).toBe('tiny');
  }
  expect(callbacks.effort).not.toHaveBeenCalled();
  range.dispatchEvent(new Event('change', { bubbles: true }));
  expect(callbacks.effort).toHaveBeenCalledWith('maxed');
  state.models.thinkingLevel = 'budgeted';
  picker.update(state, null);
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('budgeted');
  expect(card.querySelector<HTMLInputElement>('input[type=range]')?.value).toBe('1');
});

it('指针按下和原生提前 change 只预览，逐节点吸附，释放一次提交并清理拖动监听器', () => {
  const callbacks = actions();
  picker = new ModelPicker(anchor, callbacks);
  picker.update(state, null);
  anchor.click();
  const card = document.querySelector<HTMLElement>('.pi-model-card')!;
  const visual = card.querySelector<HTMLElement>('.pi-effort-visual')!;
  vi.spyOn(visual, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 28));
  const range = card.querySelector<HTMLInputElement>('input[type=range]')!;
  const value = card.querySelector('.pi-effort-value')!;
  pointer(range, 'pointerdown', 100);
  expect(value.textContent).toBe('off');
  range.dispatchEvent(new Event('change', { bubbles: true }));
  expect(callbacks.effort).not.toHaveBeenCalled();
  pointer(document, 'pointermove', 200);
  expect(value.textContent).toBe('low');
  pointer(document, 'pointermove', 300);
  expect(value.textContent).toBe('high');
  pointer(document, 'pointerup', 100, 2);
  expect(callbacks.effort).not.toHaveBeenCalled();
  pointer(document, 'pointerup', 350);
  expect(callbacks.effort).toHaveBeenCalledExactlyOnceWith('high');
  range.dispatchEvent(new Event('change', { bubbles: true }));
  expect(callbacks.effort).toHaveBeenCalledTimes(1);
  pointer(document, 'pointermove', 100);
  expect(value.textContent).toBe('high');
  expect(anchor.querySelector('.pi-chat-model-effort')?.textContent).toBe('low');
});

it('取消手势回到实际 effort，重建/关闭后的旧指针事件不提交', () => {
  const callbacks = actions();
  picker = new ModelPicker(anchor, callbacks);
  picker.update(state, null);
  anchor.click();
  const card = document.querySelector<HTMLElement>('.pi-model-card')!;
  const visual = card.querySelector<HTMLElement>('.pi-effort-visual')!;
  vi.spyOn(visual, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 200, 28));
  const range = card.querySelector<HTMLInputElement>('input[type=range]')!;
  pointer(range, 'pointerdown', 300);
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('high');
  pointer(document, 'pointercancel', 300);
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('low');
  pointer(document, 'pointerup', 300);
  expect(callbacks.effort).not.toHaveBeenCalled();
  pointer(range, 'pointerdown', 300);
  // Even if the new model has identical levels, the old gesture must be cancelled.
  state.models.current = { provider: 'other', id: 'new-model', name: 'New model' };
  picker.update(state, null);
  pointer(document, 'pointerup', 300);
  range.dispatchEvent(new Event('change', { bubbles: true }));
  expect(callbacks.effort).not.toHaveBeenCalled();
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('low');
  state.models.levels = ['off']; state.models.thinkingLevel = 'off';
  picker.update(state, null);
  pointer(range, 'pointerdown', 300);
  pointer(document, 'pointerup', 300);
  expect(callbacks.effort).not.toHaveBeenCalled();
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('off');
});

it('无可用档位不虚构节点；单档位保留居中节点和右侧值并禁用滑动', () => {
  state.models.levels = [];
  state.models.thinkingLevel = undefined;
  picker = new ModelPicker(anchor, actions());
  picker.update(state, null);
  anchor.click();
  const card = document.querySelector<HTMLElement>('.pi-model-card')!;
  expect(card.querySelectorAll('.pi-effort-node')).toHaveLength(0);
  expect(card.querySelector<HTMLInputElement>('input[type=range]')?.disabled).toBe(true);
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('—');
  state.models.levels = ['off'];
  state.models.thinkingLevel = 'off';
  picker.update(state, null);
  expect(card.querySelectorAll('.pi-effort-node')).toHaveLength(1);
  expect(card.querySelector<HTMLElement>('.pi-effort-node')?.style.left).toBe('50%');
  expect(card.querySelector<HTMLInputElement>('input[type=range]')?.disabled).toBe(true);
  expect(card.querySelector('.pi-effort-value')?.textContent).toBe('off');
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
