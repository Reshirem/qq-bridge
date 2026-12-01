// Owned bridge registrations for DSH 0.2.2+'s manager. The manager owns the child
// lifecycle, reconnect policy and cleanup; disposing this plugin withdraws its
// registration through Cordis's service effect scope.
import z from '@deepseek-ai/schemastery';

/** 由桥接托管的 MCP server 名：QQ 收发、长期记忆、以及编程交接队列。 */
export const MANAGED_SERVER_NAMES = Object.freeze(['qq', 'qq-memory', 'dev']);

export const name = 'qq-managed-mcp';
export const inject = ['mcpManager'];
export const Config = z.object({
  serverName: z.union([...MANAGED_SERVER_NAMES]).required(),
  transport: z.const('stdio').default('stdio'),
  command: z.string().required(),
  args: z.array(String).default([]),
  toolCallTimeoutMs: z.number().min(1).required(),
});

export function apply(ctx, config) {
  // Keep this boundary explicit even when called without Cordis validation.
  if (!MANAGED_SERVER_NAMES.includes(config.serverName) || config.transport !== 'stdio') {
    throw new Error(`bridge managed MCP only supports ${MANAGED_SERVER_NAMES.join(' / ')} over stdio`);
  }
  ctx.mcpManager.register(config.serverName, {
    transport: 'stdio', command: config.command, args: [...config.args],
    toolCallTimeoutMs: config.toolCallTimeoutMs,
  });
}
