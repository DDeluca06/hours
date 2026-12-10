// Void semantics against a throwaway SQLite file: pushed → voided is the only
// transition into or out of `pushed`, the row survives as an audit trail, and
// a voided entry is subsequently as immutable as a pushed one. The table DDL
// below mirrors Entry/VoidLog in schema.prisma — the point under test is the
// guards on top of the schema, not the schema itself.

import './entries.test-env.js';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entry } from '@hours/core';
import { prisma, withBusyRetry } from './client.js';
import {
  attachTaskToPushed,
  createEntries,
  deleteEntry,
  getEntry,
  logVoid,
  updateEntry,
  voidEntry,
} from './entries.js';

vi.mock('./client.js', async (importOriginal) => {
  const client = await importOriginal<typeof import('./client.js')>();
  return { ...client, withBusyRetry: vi.fn(client.withBusyRetry) };
});

const CREATE_ENTRY_TABLE = `
  CREATE TABLE IF NOT EXISTS "Entry" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "day" TEXT NOT NULL,
    "person" TEXT NOT NULL,
    "projectKey" TEXT NOT NULL,
    "minutes" INTEGER NOT NULL,
    "activity" TEXT NOT NULL,
    "rangesJson" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "provenance" TEXT,
    "signalIdsJson" TEXT,
    "sheetRange" TEXT,
    "pushedAt" DATETIME,
    "taskId" TEXT,
    "pushLeaseAt" DATETIME,
    "pushLeaseBy" TEXT,
    "voidReason" TEXT,
    "supersededBy" TEXT,
    "createdAt" DATETIME NOT NULL,
    "updatedAt" DATETIME NOT NULL
  );
`;
const CREATE_VOID_LOG_TABLE = `
  CREATE TABLE IF NOT EXISTS "VoidLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "entryId" TEXT NOT NULL,
    "voidReason" TEXT NOT NULL,
    "supersededBy" TEXT,
    "sheetRange" TEXT,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL
  );
`;

beforeAll(async () => {
  await prisma.$executeRawUnsafe(CREATE_ENTRY_TABLE);
  await prisma.$executeRawUnsafe(CREATE_VOID_LOG_TABLE);
});

beforeEach(async () => {
  await prisma.voidLog.deleteMany({});
  await prisma.entry.deleteMany({});
});

const pushedEntry: Entry = {
  day: '2026-09-08',
  person: 'D',
  projectKey: 'north10',
  minutes: 165,
  activity: 'Development',
  ranges: [{ startMin: 555, endMin: 720 }],
  status: 'pushed',
};

describe('voidEntry', () => {
  it('refuses a draft or approved entry — voiding is only for what already left the sheet', async () => {
    const [draft] = await createEntries([{ ...pushedEntry, status: 'draft' }]);
    await expect(voidEntry(draft!.id, { voidReason: 'duplicate' })).rejects.toThrow(/not pushed/);

    const [approved] = await createEntries([{ ...pushedEntry, status: 'approved' }]);
    await expect(voidEntry(approved!.id, { voidReason: 'duplicate' })).rejects.toThrow(/not pushed/);
  });

  it('requires a non-empty reason', async () => {
    const [entry] = await createEntries([pushedEntry]);
    await expect(voidEntry(entry!.id, { voidReason: '' })).rejects.toThrow(/voidReason is required/);
    await expect(voidEntry(entry!.id, { voidReason: '   ' })).rejects.toThrow(/voidReason is required/);
  });

  it('flips pushed → voided, keeping the row and recording the reason', async () => {
    const [entry] = await createEntries([pushedEntry]);
    const voided = await voidEntry(entry!.id, { voidReason: 'duplicate of j9xcwt, #379/380/381' });

    expect(voided.status).toBe('voided');
    expect(voided.voidReason).toBe('duplicate of j9xcwt, #379/380/381');
    expect(voided.minutes).toBe(pushedEntry.minutes);
    expect(voided.day).toBe(pushedEntry.day);

    const reread = await getEntry(entry!.id);
    expect(reread?.status).toBe('voided');
  });

  it('records supersededBy when the void is a duplicate of another entry', async () => {
    const [canonical] = await createEntries([{ ...pushedEntry, minutes: 270 }]);
    const [dup] = await createEntries([pushedEntry]);

    const voided = await voidEntry(dup!.id, {
      voidReason: 'duplicate of the canonical entry',
      supersededBy: canonical!.id,
    });
    expect(voided.supersededBy).toBe(canonical!.id);
  });

  it('cannot be voided twice — the second call finds it already not-pushed', async () => {
    const [entry] = await createEntries([pushedEntry]);
    await voidEntry(entry!.id, { voidReason: 'first strike' });
    await expect(voidEntry(entry!.id, { voidReason: 'second strike' })).rejects.toThrow(/not pushed/);
  });

  it('throws for an unknown id', async () => {
    await expect(voidEntry('does-not-exist', { voidReason: 'x' })).rejects.toThrow(/no entry/);
  });
});

describe('voided entries are as immutable as pushed ones', () => {
  it('updateEntry refuses a voided entry', async () => {
    const [entry] = await createEntries([pushedEntry]);
    const voided = await voidEntry(entry!.id, { voidReason: 'wrong' });
    await expect(updateEntry(voided.id, { minutes: 30 })).rejects.toThrow(/voided/);
  });

  it('deleteEntry refuses a voided entry', async () => {
    const [entry] = await createEntries([pushedEntry]);
    const voided = await voidEntry(entry!.id, { voidReason: 'wrong' });
    await expect(deleteEntry(voided.id)).rejects.toThrow(/voided/);
  });
});

describe('logVoid', () => {
  it('records both successful and failed void attempts', async () => {
    const [entry] = await createEntries([pushedEntry]);
    await logVoid({ entryId: entry!.id, voidReason: 'dup', ok: true, sheetRange: "'Tab'!A5:E5" });
    await logVoid({ entryId: entry!.id, voidReason: 'dup', ok: false, error: 'sheet write failed' });

    const rows = await prisma.voidLog.findMany({ where: { entryId: entry!.id }, orderBy: { createdAt: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows[0]?.ok).toBe(true);
    expect(rows[0]?.sheetRange).toBe("'Tab'!A5:E5");
    expect(rows[1]?.ok).toBe(false);
    expect(rows[1]?.error).toBe('sheet write failed');
  });
});

describe('updateEntry task attribution', () => {
  it('updates and clears the task with its provenance', async () => {
    const [entry] = await createEntries([{
      ...pushedEntry, status: 'approved', taskId: '5', provenance: 'inferred, task #5 via refs',
    }]);
    const changed = await updateEntry(entry!.id, { taskId: '8' });
    expect(changed.taskId).toBe('8');
    expect(changed.provenance).toBe('inferred, task #5 via refs; task #8 set manually');

    const cleared = await updateEntry(entry!.id, { taskId: null });
    expect(cleared.taskId).toBeUndefined();
    expect(cleared.provenance).toBe('inferred, task #5 via refs; task #8 set manually; task cleared manually');
  });

  it('preserves provenance when the supplied task id is unchanged', async () => {
    const [entry] = await createEntries([{
      ...pushedEntry, status: 'draft', taskId: '5', provenance: 'inferred, task #5 via refs',
    }]);
    const updated = await updateEntry(entry!.id, { taskId: '5' });
    expect(updated.provenance).toBe(entry!.provenance);
  });

  it('rejects a stale task edit without overwriting the winning task or provenance', async () => {
    const [entry] = await createEntries([{ ...pushedEntry, status: 'draft' }]);
    // Let the competing edit commit between this edit's read and write.
    vi.mocked(withBusyRetry).mockImplementationOnce(async (operation) => {
      await updateEntry(entry!.id, { taskId: '6' });
      return operation();
    });
    await expect(updateEntry(entry!.id, { taskId: '7' })).rejects.toThrow(/changed underneath/);
    expect(await getEntry(entry!.id)).toMatchObject({ taskId: '6', provenance: 'task #6 set manually' });
  });
});

describe('attachTaskToPushed', () => {
  it('sets taskId on a pushed entry that has none, and nothing else', async () => {
    const [entry] = await createEntries([{ ...pushedEntry, provenance: 'logged via MCP' }]);
    await expect(updateEntry(entry!.id, { taskId: '136' })).rejects.toThrow(/already in the sheet/);
    const updated = await attachTaskToPushed(entry!.id, '136');
    expect(updated.taskId).toBe('136');
    expect(updated.status).toBe('pushed');
    expect(updated.minutes).toBe(pushedEntry.minutes);
    expect(updated.provenance).toBe('logged via MCP');
  });

  it('refuses to re-point an entry that already has a task', async () => {
    const [entry] = await createEntries([{ ...pushedEntry, taskId: '10' }]);
    await expect(attachTaskToPushed(entry!.id, '11')).rejects.toThrow(/already attached/);
  });

  it('refuses non-pushed and voided entries', async () => {
    const [draft] = await createEntries([{ ...pushedEntry, status: 'draft' }]);
    await expect(attachTaskToPushed(draft!.id, '136')).rejects.toThrow(/not pushed/);
    const [entry] = await createEntries([pushedEntry]);
    await voidEntry(entry!.id, { voidReason: 'wrong' });
    await expect(attachTaskToPushed(entry!.id, '136')).rejects.toThrow(/not pushed/);
  });
});
