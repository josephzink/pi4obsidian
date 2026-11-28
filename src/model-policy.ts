import { modelKey, type ChatModel, type ModelSettings } from './model-settings';

export interface ModelPolicy { visibleModels: string[] | null; defaultModel: string | null; defaultEffort?: string }

export function modelScopeError(model: Pick<ChatModel, 'provider' | 'id'> | undefined, policy: ModelPolicy): string | undefined {
  if (policy.visibleModels?.length === 0) return '尚未选择可用模型，请在插件设置中勾选模型范围。';
  if (model && policy.visibleModels !== null && !policy.visibleModels.includes(modelKey(model))) return '当前模型不在插件设置的范围内，请先切换到范围内模型或修改模型范围。';
}

/** New connections only. Restoring a session must not rewrite its model/history. */
export function initialModel(models: ModelSettings, policy: ModelPolicy): ChatModel {
  if (policy.defaultModel) {
    if (policy.visibleModels !== null && !policy.visibleModels.includes(policy.defaultModel)) throw new Error('默认模型不在所选范围内，请在插件设置中重新选择。');
    const model = models.available.find((item) => modelKey(item) === policy.defaultModel);
    if (!model) throw new Error('设置的默认模型暂不可用，请在插件设置中重新选择；不会回退到 Pi 全局模型。');
    return model;
  }
  if (policy.visibleModels === null && models.current) return models.current;
  const candidates = models.available.filter((model) => !modelScopeError(model, policy));
  const model = candidates.find((item) => modelKey(item) === modelKey(models.current)) ?? candidates[0];
  if (!model) throw new Error('所选模型范围内没有可用模型，请在插件设置中勾选可用模型；不会回退到范围外模型。');
  return model;
}
