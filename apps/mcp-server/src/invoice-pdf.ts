// ---------------------------------------------------------------------------
// Invoice PDF rendering.
//
// A small, deliberately plain layout: header, billed-to block, a hand-drawn
// task table (pdfkit has no table primitive), and a total. This matches the
// shape of the invoices the team already sends by hand — TASK / RATE / HOURS
// / TOTAL, one row per project+activity, a Total Hours line and a TOTAL DUE
// — not their exact type design. The point is a correct, readable bill.
// ---------------------------------------------------------------------------

import PDFDocument from 'pdfkit';
import { formatUsd, billableHours, type TaskLine } from '@hours/core';

export interface InvoicePdfBilledTo {
  name: string;
  addressLines: readonly string[];
  phone: string | undefined;
}

export interface InvoicePdfInput {
  invoiceNumber: number;
  /** e.g. "APRIL 15th, 2026" — the date the invoice is issued, not the period it bills for. */
  issueDateLabel: string;
  /** e.g. "August" — the "MONTH OF:" line. */
  monthLabel: string;
  billedTo: InvoicePdfBilledTo;
  rateUsdPerHour: number;
  lines: readonly TaskLine[];
  totalMinutes: number;
  totalAmountCents: number;
}

/** Renders one invoice to a PDF byte buffer. Pure — the caller decides where it lands. */
export function renderInvoicePdf(input: InvoicePdfInput): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const doc = new PDFDocument({ size: 'letter', margin: 54 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolvePromise(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const width = right - left;
    const bottom = doc.page.height - doc.page.margins.bottom;

    const colTask = left;
    const colRate = left + width * 0.52;
    const colHours = left + width * 0.7;
    const colTotal = left + width * 0.86;
    const rateLabel = `${formatUsd(Math.round(input.rateUsdPerHour * 100))}/hr`;

    function row(y: number, task: string, rate: string, hours: string, total: string, bold: boolean): void {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10);
      doc.text(task, colTask, y, { width: colRate - colTask - 8 });
      doc.text(rate, colRate, y, { width: colHours - colRate - 8, align: 'right' });
      doc.text(hours, colHours, y, { width: colTotal - colHours - 8, align: 'right' });
      doc.text(total, colTotal, y, { width: right - colTotal, align: 'right' });
    }

    function header(): void {
      doc.font('Helvetica-Bold').fontSize(28).text('INVOICE', left, doc.y);
      doc.font('Helvetica').fontSize(10).text(`#${input.invoiceNumber}`, left, doc.y + 2);
      doc.text(input.issueDateLabel, left);
      doc.moveDown(1.2);
      doc.font('Helvetica-Bold').fontSize(11).text('BILLED TO:', left);
      doc.font('Helvetica').fontSize(10).text(input.billedTo.name, left);
      for (const line of input.billedTo.addressLines) doc.text(line, left);
      if (input.billedTo.phone) doc.text(input.billedTo.phone, left);
      doc.moveDown(0.8);
      doc.font('Helvetica-Bold').fontSize(10).text(`MONTH OF: ${input.monthLabel}`, left);
      doc.moveDown(1.2);
    }

    header();

    let y = doc.y;
    row(y, 'TASK', 'RATE', 'HOURS', 'TOTAL', true);
    y += 16;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1).stroke();
    y += 10;

    for (const line of input.lines) {
      // Leave room for the footer (three lines + spacing) so it never lands mid-page-break.
      if (y > bottom - 120) {
        doc.addPage();
        y = doc.page.margins.top;
      }
      row(y, line.label, rateLabel, billableHours(line.minutes).toFixed(2), formatUsd(line.amountCents), false);
      y += 20;
    }

    if (y > bottom - 100) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    y += 4;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(1).stroke();
    y += 12;

    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .text(`Total Hours: ${billableHours(input.totalMinutes).toFixed(2)}h`, left, y);
    y += 22;
    doc.fontSize(15).text(`TOTAL DUE: ${formatUsd(input.totalAmountCents)}`, left, y);
    y += 28;
    doc.font('Helvetica-Bold').fontSize(11).text('THANK YOU!', left, y);

    doc.end();
  });
}
