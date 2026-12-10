export interface ToolCall {
  name: string;
  input: unknown;
  ok: boolean;
}

type Touch = { id: string; strength: 'declared' | 'write' };

export type TouchResult = ({ kind: 'task' } & Touch) | { kind: 'ambiguous' } | null;

export function wpTouch(call: ToolCall): Touch | null {
  if (call.ok !== true || typeof call.input !== 'object' || call.input === null) return null;
  const match = /^mcp__(.+?)__(.+)$/.exec(call.name);
  const server = match?.[1]?.toLowerCase();
  const tool = match?.[2];
  if (!server || server.startsWith('claude_ai_')) return null;

  const input = call.input as Record<string, unknown>;
  let value: unknown;
  let strength: Touch['strength'];
  if (server.includes('hours') && tool === 'start_timer') {
    value = input['taskId'];
    strength = 'declared';
  } else if (
    server.includes('openproject') &&
    (tool === 'op_update_work_package' || tool === 'op_comment_work_package')
  ) {
    value = input['id'];
    strength = 'write';
  } else {
    return null;
  }

  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const id = String(value);
  // No leading zeros: commit refs yield '12', so '012' would read as a different task.
  return /^[1-9]\d*$/.test(id) ? { id, strength } : null;
}

export function taskFromToolCalls(calls: readonly ToolCall[]): TouchResult {
  const declared = new Set<string>();
  const writes = new Set<string>();
  for (const call of calls) {
    const touch = wpTouch(call);
    if (touch) (touch.strength === 'declared' ? declared : writes).add(touch.id);
  }

  const strongest = declared.size > 0 ? declared : writes;
  if (strongest.size > 1) return { kind: 'ambiguous' };
  const [id] = strongest;
  return id === undefined
    ? null
    : { kind: 'task', id, strength: declared.size > 0 ? 'declared' : 'write' };
}
