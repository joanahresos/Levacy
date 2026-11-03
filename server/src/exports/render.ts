/**
 * Report renderers. Every export carries the report header: accounting basis, period,
 * source records, generation timestamp (Eastern Time) and reconciliation status.
 * PROVISIONAL reports are watermarked.
 */
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { formatDate, formatTimestampET, formatUSD, toCents, type CellValue, type Report, type ReportColumn } from '@levacy/core';

export type ExportFormat = 'csv' | 'xlsx' | 'pdf';

function display(v: CellValue, type: ReportColumn['type']): string {
  if (v === null || v === undefined) return '';
  if (type === 'money') {
    if (typeof v === 'bigint') return formatUSD(v);
    if (typeof v === 'string' && /^-?\d+(\.\d{1,2})?$/.test(v)) return formatUSD(toCents(v));
    return String(v);
  }
  if (type === 'date') return formatDate(String(v));
  return String(v);
}

function headerLines(r: Report): string[][] {
  return [
    ['Levacy Legal — Levacy Billing Intelligence'],
    [r.title],
    ['Period', r.period.label],
    ['Scope', r.scope],
    ['Accounting basis', r.accountingBasis],
    ['Reconciliation status', `${r.reconciliation.status}: ${r.reconciliation.statement}`],
    ['Source records', Object.entries(r.sourceRecords).map(([k, v]) => `${k}: ${v}`).join('; ') || 'none'],
    ['Generated', `${formatTimestampET(r.generatedAt)} by ${r.generatedBy}`],
    ['Confidential', 'Contains client financial information. Do not forward outside the firm.'],
  ];
}

const csvCell = (s: string) => {
  // Neutralise spreadsheet formula injection and quote.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\$?[\d,]+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function renderCsv(r: Report): Buffer {
  const lines: string[] = headerLines(r).map((l) => l.map(csvCell).join(','));
  for (const s of r.sections) {
    lines.push('', csvCell(s.title));
    lines.push(s.columns.map((c) => csvCell(c.label)).join(','));
    for (const row of s.rows) lines.push(s.columns.map((c) => csvCell(display(row[c.key] ?? null, c.type))).join(','));
    if (s.totals) lines.push(s.columns.map((c, i) => csvCell(i === 0 ? 'TOTAL' : c.key in s.totals! ? display(s.totals![c.key] ?? null, c.type) : '')).join(','));
    if (s.note) lines.push(csvCell(`Note: ${s.note}`));
  }
  for (const n of r.notes) lines.push(csvCell(`Note: ${n}`));
  return Buffer.from('﻿' + lines.join('\r\n'), 'utf8');
}

export async function renderXlsx(r: Report): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Levacy Billing Intelligence';
  wb.created = new Date(r.generatedAt);
  const info = wb.addWorksheet('Report information');
  for (const l of headerLines(r)) info.addRow(l);
  info.getColumn(1).width = 24;
  info.getColumn(2).width = 120;
  info.getRow(1).font = { bold: true, size: 14, color: { argb: 'FF1B2A4A' } };
  if (r.reconciliation.status === 'PROVISIONAL') info.getRow(6).font = { bold: true, color: { argb: 'FFB42318' } };
  for (const n of r.notes) info.addRow(['Note', n]);
  r.sections.forEach((s, si) => {
    const ws = wb.addWorksheet(`${si + 1}. ${s.title}`.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31));
    ws.addRow([s.title]).font = { bold: true, size: 12 };
    ws.addRow([`${r.title} · ${r.period.label} · ${r.reconciliation.status}`]).font = { italic: true, color: { argb: r.reconciliation.status === 'PROVISIONAL' ? 'FFB42318' : 'FF475467' } };
    const hdr = ws.addRow(s.columns.map((c) => c.label));
    hdr.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hdr.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1B2A4A' } }; });
    const toCell = (v: CellValue, c: ReportColumn): ExcelJS.CellValue => {
      if (v === null || v === undefined) return null;
      // Excel stores IEEE doubles; exact integer cents are converted only here, at the presentation boundary.
      if (c.type === 'money' && typeof v === 'bigint') return Number(v) / 100;
      if (c.type === 'date') return formatDate(String(v));
      if (typeof v === 'bigint') return Number(v);
      return v as ExcelJS.CellValue;
    };
    for (const row of s.rows) ws.addRow(s.columns.map((c) => toCell(row[c.key] ?? null, c)));
    if (s.totals) {
      const t = ws.addRow(s.columns.map((c, i) => (i === 0 ? 'TOTAL' : c.key in s.totals! ? toCell(s.totals![c.key] ?? null, c) : null)));
      t.font = { bold: true };
    }
    s.columns.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      col.width = Math.min(60, Math.max(12, c.label.length + 2));
      if (c.type === 'money') col.numFmt = '"$"#,##0.00;-"$"#,##0.00';
    });
    if (s.note) ws.addRow([`Note: ${s.note}`]).font = { italic: true };
    ws.views = [{ state: 'frozen', ySplit: 3 }];
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function renderPdf(r: Report): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', layout: 'landscape', margin: 36, info: { Title: r.title, Author: 'Levacy Billing Intelligence' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const navy = '#1B2A4A';
    const pageW = doc.page.width - 72;

    const watermark = () => {
      if (r.reconciliation.status !== 'PROVISIONAL') return;
      doc.save().rotate(-30, { origin: [doc.page.width / 2, doc.page.height / 2] }).fontSize(72).fillColor('#B42318').opacity(0.08)
        .text('PROVISIONAL', 0, doc.page.height / 2 - 40, { width: doc.page.width, align: 'center' }).restore().opacity(1);
    };
    doc.on('pageAdded', watermark);
    watermark();

    doc.fillColor(navy).fontSize(9).text('Levacy Legal — Levacy Billing Intelligence');
    doc.fontSize(18).text(r.title);
    doc.moveDown(0.3).fontSize(9).fillColor('#344054');
    for (const [k, v] of headerLines(r).slice(2)) doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v ?? '');
    doc.moveDown();

    for (const s of r.sections) {
      if (doc.y > doc.page.height - 120) doc.addPage();
      doc.fillColor(navy).font('Helvetica-Bold').fontSize(11).text(s.title);
      doc.moveDown(0.3);
      const cols = s.columns.slice(0, 12);
      const w = pageW / cols.length;
      const drawRow = (cells: string[], opts: { bold?: boolean; fill?: string; color?: string } = {}) => {
        const h = Math.max(14, ...cells.map((c) => doc.heightOfString(c, { width: w - 4 }) + 4));
        if (doc.y + h > doc.page.height - 40) doc.addPage();
        const y = doc.y;
        if (opts.fill) doc.rect(36, y, pageW, h).fill(opts.fill);
        doc.fillColor(opts.color ?? '#101828').font(opts.bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7);
        cells.forEach((c, i) => doc.text(c, 36 + i * w + 2, y + 2, { width: w - 4, align: cols[i]!.type === 'money' || cols[i]!.type === 'number' ? 'right' : 'left' }));
        doc.x = 36;
        doc.y = y + h;
      };
      drawRow(cols.map((c) => c.label), { bold: true, fill: navy, color: '#FFFFFF' });
      s.rows.forEach((row, i) => drawRow(cols.map((c) => display(row[c.key] ?? null, c.type)), { fill: i % 2 ? '#F2F4F7' : undefined }));
      if (s.totals) drawRow(cols.map((c, i) => (i === 0 ? 'TOTAL' : c.key in s.totals! ? display(s.totals![c.key] ?? null, c.type) : '')), { bold: true });
      if (s.columns.length > cols.length) doc.font('Helvetica-Oblique').fontSize(7).text(`${s.columns.length - cols.length} additional column(s) available in the Excel/CSV export.`);
      if (s.note) doc.moveDown(0.2).font('Helvetica-Oblique').fontSize(8).fillColor('#475467').text(`Note: ${s.note}`, 36, doc.y, { width: pageW });
      doc.moveDown();
    }
    for (const n of r.notes) doc.font('Helvetica-Oblique').fontSize(8).fillColor('#475467').text(`Note: ${n}`, 36, doc.y, { width: pageW });
    doc.end();
  });
}

export async function render(r: Report, f: ExportFormat): Promise<{ body: Buffer; contentType: string; ext: string }> {
  switch (f) {
    case 'csv':
      return { body: renderCsv(r), contentType: 'text/csv; charset=utf-8', ext: 'csv' };
    case 'xlsx':
      return { body: await renderXlsx(r), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx' };
    case 'pdf':
      return { body: await renderPdf(r), contentType: 'application/pdf', ext: 'pdf' };
  }
}
