// ---------------------------------------------------------------------------
// Invoice ledger.
//
// Insert-only, same as PushLog: a row is written once an invoice PDF has
// actually been generated, never edited afterward. This is the source of
// truth for "what's the next invoice number" — it replaces scraping
// `Invoice #<n>` filenames out of the output folder, which restarts at 1
// whenever that folder is empty or on a different machine.
// ---------------------------------------------------------------------------

import { prisma, withBusyRetry } from './client.js';

export interface RecordInvoiceArgs {
  number: number;
  person: string;
  /** YYYY-MM. */
  month: string;
  periodKind: 'monthly' | 'first-half' | 'second-half';
  periodLabel: string;
  totalMinutes: number;
  totalAmountCents: number;
  pdfPath: string;
}

export async function recordInvoice(args: RecordInvoiceArgs): Promise<void> {
  await withBusyRetry(() =>
    prisma.invoice.create({
      data: {
        number: args.number,
        person: args.person,
        month: args.month,
        periodKind: args.periodKind,
        periodLabel: args.periodLabel,
        totalMinutes: args.totalMinutes,
        totalAmountCents: args.totalAmountCents,
        pdfPath: args.pdfPath,
      },
    }),
  );
}

/** The next invoice number to assign — one past the highest recorded so far, or 1 if none exist. */
export async function nextInvoiceNumber(): Promise<number> {
  const result = await withBusyRetry(() =>
    prisma.invoice.aggregate({ _max: { number: true } }),
  );
  return (result._max.number ?? 0) + 1;
}
