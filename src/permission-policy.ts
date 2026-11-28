export const permissionModes = ['pi-default', 'read-only', 'confirm'] as const;
export type PermissionMode = typeof permissionModes[number];
export const permissionLabels: Record<PermissionMode, string> = {
  'pi-default': 'Pi 默认', 'read-only': '只读', confirm: '逐次确认',
};
export const POLICY_VERSION = 1;
export const APPROVAL_TIMEOUT_MS = 120_000;
export function isPermissionMode(value: unknown): value is PermissionMode {
  return permissionModes.some((mode) => mode === value);
}

// Names and unverified readOnlyHint annotations are not proof of a read-only tool.
// In particular, an extension can override `read`, or load proxy/MCP tools late.
export function isBuiltinReader(tool: {
  name: string;
  sourceInfo: { source: string; path: string };
  reachesTools?: unknown;
} | undefined): boolean {
  return !!tool && ['read', 'ls', 'find', 'grep'].includes(tool.name)
    && tool.sourceInfo.source === 'builtin' && tool.sourceInfo.path === `builtin:${tool.name}`
    && !tool.reachesTools;
}
