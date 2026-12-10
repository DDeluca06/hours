import { describe, expect, it } from 'vitest';
import { taskFromToolCalls, wpTouch } from './wptouch.js';

const start = (id: unknown) => ({
  name: 'mcp__local-hours__start_timer',
  input: { taskId: id },
  ok: true,
});

const update = (id: unknown) => ({
  name: 'mcp__local-OpenProject__op_update_work_package',
  input: { id },
  ok: true,
});

describe('wpTouch', () => {
  it.each([
    [start(12), '12', 'declared'],
    [start('12'), '12', 'declared'],
    [update(13), '13', 'write'],
    [update('13'), '13', 'write'],
    [{ name: 'mcp__openproject__op_comment_work_package', input: { id: 14 }, ok: true }, '14', 'write'],
    [{ name: 'mcp__openproject__op_comment_work_package', input: { id: '14' }, ok: true }, '14', 'write'],
  ] as const)('accepts %j', (call, id, strength) => {
    expect(wpTouch(call)).toEqual({ id, strength });
  });

  it.each([
    'mcp__openproject__op_get_work_package',
    'mcp__openproject__op_log_time',
    'mcp__openproject__op_list_time_entries',
    'mcp__openproject__op_search_work_packages',
    'mcp__openproject__op_list_work_packages',
    'mcp__openproject__op_create_work_package',
    'mcp__openproject__create_work_package',
    'mcp__hours__edit_entries',
    'mcp__other__op_update_work_package',
    'mcp__claude_ai_OpenProject__op_update_work_package',
  ])('ignores %s', (name) => {
    expect(wpTouch({ name, input: { id: 12, taskId: 12, workPackage: 12 }, ok: true })).toBeNull();
  });

  it.each([0, 'abc', undefined, -1, 1.5])('rejects invalid id %s', (id) => {
    expect(wpTouch(update(id))).toBeNull();
  });

  it('requires a successful result and the expected input key', () => {
    expect(wpTouch({ ...update(12), ok: false })).toBeNull();
    expect(wpTouch({ ...start(12), input: { id: 12 } })).toBeNull();
    expect(wpTouch({ ...update(12), input: { taskId: 12 } })).toBeNull();
  });
});

describe('taskFromToolCalls', () => {
  it('rejects ids with leading zeros so they cannot disagree with commit refs', () => {
    expect(taskFromToolCalls([start('012')])).toBeNull();
    expect(taskFromToolCalls([start('12')])).toMatchObject({ kind: 'task', id: '12' });
  });

  it('uses a declaration over a write to a different WP', () => {
    expect(taskFromToolCalls([update(13), start(12)])).toEqual({
      kind: 'task', id: '12', strength: 'declared',
    });
  });

  it('keeps conflicting declarations and conflicting writes ambiguous', () => {
    expect(taskFromToolCalls([start(12), start(13), update(12)])).toEqual({ kind: 'ambiguous' });
    expect(taskFromToolCalls([update(12), update(13)])).toEqual({ kind: 'ambiguous' });
  });

  it('counts repeated successful calls to the same WP once', () => {
    expect(taskFromToolCalls([update(12), update('12'), { ...update(13), ok: false }])).toEqual({
      kind: 'task', id: '12', strength: 'write',
    });
  });

  it('returns no evidence when every call is irrelevant', () => {
    expect(taskFromToolCalls([update(undefined)])).toBeNull();
  });
});
