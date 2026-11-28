import { modelKey, validText, type ChatModel } from './model-settings';

/** null permits all Pi models; [] is an intentional empty model range. */
export type VisibleModels = string[] | null;
export class PluginPreferences {
  private data: Record<string, unknown>;
  private listeners = new Set<() => void>();
  private writes = Promise.resolve();

  constructor(saved: unknown, private readonly persist: (data: Record<string, unknown>) => Promise<void>) {
    const data = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
    const selected = readSelection(data.visibleModels);
    const defaultModel = readModelKey(data.defaultModel);
    this.data = { ...data, piPath: typeof data.piPath === 'string' ? data.piPath : '', visibleModels: selected,
      defaultModel: defaultModel && (selected === null || selected.includes(defaultModel)) ? defaultModel : null };
    if (!this.defaultModel || !validText(data.defaultEffort)) delete this.data.defaultEffort;
  }
  get piPath(): string { return this.data.piPath as string; }
  get visibleModels(): VisibleModels { return this.data.visibleModels === null ? null : [...this.data.visibleModels as string[]]; }
  get defaultModel(): string | null { return this.data.defaultModel as string | null; }
  get defaultEffort(): string | undefined { return this.data.defaultEffort as string | undefined; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  setPiPath(path: string): Promise<void> { this.data.piPath = path; return this.save(); }
  setVisibleModels(keys: VisibleModels): Promise<void> {
    const selected = readSelection(keys);
    this.data.visibleModels = selected;
    if (this.defaultModel && selected !== null && !selected.includes(this.defaultModel)) {
      this.data.defaultModel = null;
      delete this.data.defaultEffort;
    }
    return this.save();
  }
  async setDefaultModel(key: string | null): Promise<void> {
    const normalized = readModelKey(key);
    if (key !== null && !normalized) throw new Error('默认模型标识无效。');
    if (normalized && this.visibleModels !== null && !this.visibleModels.includes(normalized)) throw new Error('默认模型必须在勾选范围内。');
    if (normalized !== this.defaultModel) delete this.data.defaultEffort;
    this.data.defaultModel = normalized;
    await this.save();
  }
  async setDefaultEffort(level: string | null): Promise<void> {
    if (level === null) delete this.data.defaultEffort;
    else {
      if (!this.defaultModel || !validText(level)) throw new Error('请先选择默认模型及其支持的 effort。');
      this.data.defaultEffort = level;
    }
    await this.save();
  }

  private save(): Promise<void> {
    const snapshot = structuredClone(this.data);
    // Rapid checkbox/path edits must not let an older save overwrite a newer one.
    const write = this.writes = this.writes.catch(() => {}).then(() => this.persist(snapshot));
    for (const listener of this.listeners) listener();
    return write;
  }
}

function readSelection(value: unknown): VisibleModels {
  if (!Array.isArray(value)) return null;
  const keys = new Set<string>();
  for (const item of value) {
    const key = readModelKey(item);
    if (key) keys.add(key);
  }
  return [...keys];
}

function readModelKey(value: unknown): string | null {
  if (typeof value === 'string') try {
    const pair: unknown = JSON.parse(value);
    if (Array.isArray(pair) && pair.length === 2 && validText(pair[0]) && validText(pair[1])) return modelKey({ provider: pair[0], id: pair[1] });
  } catch { /* Invalid preference keys are not Pi configuration. */ }
  return null;
}

export function visibleModels(models: ChatModel[], selected: VisibleModels): ChatModel[] {
  return selected === null ? models : models.filter((model) => selected.includes(modelKey(model)));
}
export function groupModels(models: ChatModel[], query = ''): [string, ChatModel[]][] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const groups = new Map<string, ChatModel[]>();
  for (const model of models) {
    const haystack = `${model.name} ${model.id} ${model.provider}`.toLocaleLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;
    const group = groups.get(model.provider) ?? [];
    group.push(model);
    groups.set(model.provider, group);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}
