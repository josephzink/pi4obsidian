import { ModelPicker } from '../../src/model-picker';
import { NoteMention } from '../../src/note-mention';
import { PermissionPicker } from '../../src/permission-picker';
import { ModelPreferencesPanel } from '../../src/model-preferences-panel';
import { PluginPreferences } from '../../src/plugin-preferences';
import { modelKey } from '../../src/model-settings';
import type { ChatState } from '../../src/chat-session';
import { installDomHelpers } from '../fixtures/obsidian-ui';

installDomHelpers();
const panel = document.body.createDiv({ cls: 'pi4obsidian-chat browser-fixture' });
panel.createEl('strong', { text: 'Model picker · isolated browser fixture' });
const log = panel.createDiv({ cls: 'pi-chat-log', text: 'No Obsidian Vault, Pi process, credentials or model requests are used.' });
log.createEl('a', { text: 'Fixture link', attr: { href: '#fixture' } });
log.createEl('details').createEl('summary', { text: 'Fixture details' });
const history = log.createDiv({ cls: 'pi-chat-history' });
history.createEl('button', { cls: 'pi-chat-history-open', text: 'Current', attr: { 'aria-current': 'true' } });
history.createEl('button', { cls: 'pi-chat-history-open', text: 'Other' });
const composer = panel.createEl('form', { cls: 'pi-chat-composer' });
composer.onsubmit = (event) => event.preventDefault();
const inputArea = composer.createDiv({ cls: 'pi-chat-input-area' });
const textarea = inputArea.createEl('textarea', { attr: { rows: '4', placeholder: 'Task…' } });
const notes = new NoteMention(textarea, inputArea, { search: () => ['One.md', 'Two.md', 'Three.md'], choose: () => {}, error: (error) => { throw error; } });
const actions = composer.createDiv({ cls: 'pi-chat-actions' });
const anchor = actions.createEl('button', { attr: { type: 'button' } });
const permission = actions.createEl('button', { attr: { type: 'button' } });
const permissionPicker = new PermissionPicker(permission, 'fixture-permission', (mode) => { state.permissionMode = mode; permissionPicker.update(state); });
actions.createEl('button', { text: '发送', cls: 'pi-chat-task-button', attr: { type: 'submit' } });

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function initial(): ChatState {
  const current = { provider: 'openai', id: 'test-model', name: 'GPT-5.4' };
  return {
    phase: 'idle', permissionMode: 'pi-default', sessionFile: '/fixture/session.jsonl',
    models: { current, available: [current, { provider: 'anthropic', id: 'other-test-model', name: 'Claude' }], thinkingLevel: 'low', levels },
    entries: [], dialogs: [], contexts: [], sessions: [],
  };
}
let state = initial();
const settings = document.body.createDiv({ cls: 'model-settings-fixture' });
const defaultModel = modelKey(state.models.current);
const preferences = new PluginPreferences({ visibleModels: [defaultModel], defaultModel, defaultEffort: 'max' }, async () => {});
new ModelPreferencesPanel(settings, preferences, {
  session: () => ({
    subscribe: (listener) => { listener(initial()); return () => {}; },
    modelLevels: (key) => key === defaultModel ? levels : [],
    refreshModels: async () => {},
  }),
  subscribeSession: () => () => {},
  openChat: async () => {},
});
const calls: string[] = [];
const events: { type: string; value: string }[] = [];
for (const type of ['pointerdown', 'pointerup', 'input', 'change']) document.addEventListener(type, (event) => {
  const target = event.target as HTMLInputElement;
  if (target.matches('.pi-effort-range')) events.push({ type, value: target.value });
}, true);
const picker = new ModelPicker(anchor, {
  model: (model) => { state.models.current = model; picker.update(state, null); },
  effort: (level) => { calls.push(level); state.models.thinkingLevel = level; picker.update(state, null); },
  refresh: () => picker.update(state, null),
});
picker.update(state, null);
permissionPicker.update(state);

const fixture = {
  calls,
  events,
  levels,
  reset(theme: string) {
    picker.hide();
    state = initial();
    calls.length = 0;
    events.length = 0;
    panel.style.width = '430px';
    document.body.dataset.theme = theme;
    picker.update(state, null);
    permissionPicker.update(state);
  },
  name(name: string) { state.models.current!.name = name; picker.update(state, null); },
  width(width: number) { panel.style.width = `${width}px`; },
  open() { anchor.click(); },
  openPermissions() { permission.click(); },
  openNotes() {
    textarea.focus();
    textarea.value = '@';
    textarea.setSelectionRange(1, 1);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  },
  closeNotes() { notes.reset(); textarea.value = ''; textarea.blur(); },
};
Object.assign(window, { pickerFixture: fixture });
