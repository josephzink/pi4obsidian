import type { ChatState } from './chat-session';
import { ComposerCard, navigateCardOptions } from './composer-card';
import { permissionLabels, permissionModes, type PermissionMode } from './permission-policy';

export class PermissionPicker {
  private readonly popup: ComposerCard;
  private readonly value: HTMLElement;
  private mode?: PermissionMode;

  constructor(private readonly trigger: HTMLButtonElement, private readonly id: string, private readonly select: (mode: PermissionMode) => void) {
    trigger.disabled = true;
    trigger.classList.add('pi-chat-permissions');
    const label = trigger.createSpan({ cls: 'pi-chat-sr-only', text: '权限模式：', attr: { id: `${id}-label` } });
    this.value = trigger.createSpan({ cls: 'pi-chat-permission-value', text: '未连接', attr: { id: `${id}-value` } });
    trigger.setAttribute('aria-labelledby', `${label.id} ${this.value.id}`);
    this.popup = new ComposerCard(trigger, { id, width: 220, align: 'end', show: () => this.show() });
  }

  update(state: ChatState): void {
    this.mode = state.sessionFile && !['disconnected', 'error', 'closing', 'switching'].includes(state.phase) ? state.permissionMode : undefined;
    this.value.textContent = this.mode ? permissionLabels[this.mode] : '未连接';
    this.trigger.disabled = state.phase !== 'idle' || !this.mode;
    this.trigger.setAttribute('aria-busy', String(state.configuration === 'permission'));
    if (this.trigger.disabled) this.popup.hide();
  }

  hide(): void { this.popup.hide(); }
  destroy(): void { this.popup.destroy(); }

  private show(): void {
    const card = this.popup.mount('pi-permission-card');
    const header = card.createDiv({ cls: 'pi-model-card-header' });
    header.createEl('strong', { text: '权限模式', attr: { id: `${this.id}-heading` } });
    const list = card.createDiv({ cls: 'pi-model-card-list', attr: { role: 'listbox', 'aria-labelledby': `${this.id}-heading` } });
    for (const mode of permissionModes) {
      const selected = mode === this.mode;
      const option = list.createEl('button', { text: permissionLabels[mode], cls: 'pi-model-option', attr: { type: 'button', role: 'option', 'aria-selected': String(selected) } });
      option.dataset.mode = mode;
      option.tabIndex = selected ? 0 : -1;
      option.onclick = () => {
        if (this.popup.element !== card || this.trigger.disabled) return;
        this.popup.hide(true);
        if (mode !== this.mode) this.select(mode);
      };
    }
    list.onkeydown = (event) => navigateCardOptions(event, list);
    this.popup.position();
    list.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus();
  }
}
