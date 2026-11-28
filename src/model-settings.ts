import { object } from './rpc-process';

// Deliberately retain only display/selection fields. Full Pi models may contain
// endpoint headers or other provider configuration that does not belong in UI state.
export interface ChatModel { provider: string; id: string; name: string }
export interface ModelSettings {
  current?: ChatModel;
  available: ChatModel[];
  thinkingLevel?: string;
  levels: string[];
  uncertain?: boolean;
  scopeError?: string;
  error?: string;
  notice?: string;
}
export function modelKey(model: Pick<ChatModel, 'provider' | 'id'> | undefined): string {
  return model ? JSON.stringify([model.provider, model.id]) : '';
}
export function parseModel(value: unknown): ChatModel | undefined {
  if (value === undefined || value === null) return undefined;
  const row = object(value);
  if (!validText(row.provider) || !validText(row.id)) throw new Error('Pi 返回的模型信息不完整。');
  return { provider: row.provider, id: row.id, name: validText(row.name) ? row.name : row.id };
}
export function parseModels(value: unknown): ChatModel[] {
  if (!Array.isArray(value)) throw new Error('Pi 未返回可用模型列表，请检查 RPC 版本。');
  const models = new Map<string, ChatModel>();
  for (const row of value) {
    const model = parseModel(row);
    if (!model) throw new Error('Pi 返回的可用模型记录无效。');
    models.set(modelKey(model), model);
  }
  return [...models.values()];
}
export function parseLevels(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || !value.every(validText)) throw new Error('Pi 未返回受支持的思考等级，请检查 RPC 版本。');
  return [...new Set(value)];
}
export function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 1_024;
}
