/**
 * Legacy Bill Tracker import (Section 11). Read-only with respect to the Google Sheet:
 * this module never writes to the spreadsheet.
 *
 * Two inputs are supported:
 *   1. An .xlsx export of the workbook (File → Download → Microsoft Excel). Preserves formulas.
 *   2. The Google Sheets API (spreadsheets.readonly scope) using a service account.
 */
import { createSign } from 'node:crypto';
import ExcelJS from 'exceljs';
import { analyzeTracker, toDecimalString, type SheetCell, type SheetTab } from '@levacy/core';
import { sha256 } from '../crypto.js';
import type { Queryable } from '../db/pool.js';
import { finishRun, startRun } from '../repo/ingest.js';

export async function readXlsx(buf: Buffer): Promise<SheetTab[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const tabs: SheetTab[] = [];
  wb.eachSheet((ws) => {
    const rows: SheetCell[][] = [];
    ws.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const cells: SheetCell[] = [];
      row.eachCell({ includeEmpty: true }, (cell, col) => {
        cells[col - 1] = toSheetCell(cell.value);
      });
      rows[rowNumber - 1] = cells;
    });
    for (let i = 0; i < rows.length; i++) rows[i] ??= [];
    tabs.push({ name: ws.name, rows });
  });
  return tabs;
}

function toSheetCell(v: ExcelJS.CellValue): SheetCell {
  if (v === null || v === undefined) return { v: null };
  if (typeof v === 'number') return { v, t: 'n' };
  if (typeof v === 'string') return { v, t: 's' };
  if (typeof v === 'boolean') return { v, t: 'b' };
  if (v instanceof Date) return { v: `${String(v.getUTCMonth() + 1)}/${v.getUTCDate()}/${v.getUTCFullYear()}`, t: 'd' };
  if (typeof v === 'object') {
    if ('formula' in v || 'sharedFormula' in v) {
      const fv = v as ExcelJS.CellFormulaValue & { sharedFormula?: string };
      const res = fv.result as unknown;
      const inner = res instanceof Date ? toSheetCell(res) : res && typeof res === 'object' && 'error' in (res as object) ? { v: String((res as { error: string }).error), t: 'e' as const } : toSheetCell(res as ExcelJS.CellValue);
      return { ...inner, f: `=${fv.formula ?? fv.sharedFormula ?? ''}` };
    }
    if ('richText' in v) return { v: (v as ExcelJS.CellRichTextValue).richText.map((r) => r.text).join(''), t: 's' };
    if ('text' in v) return { v: String((v as ExcelJS.CellHyperlinkValue).text), t: 's' };
    if ('error' in v) return { v: String((v as ExcelJS.CellErrorValue).error), t: 'e' };
  }
  return { v: String(v), t: 's' };
}

/** Read the workbook through the Google Sheets API (read-only scope). */
export async function readGoogleSheet(serviceAccountJsonB64: string, spreadsheetId: string, fetchImpl: typeof fetch = fetch): Promise<{ title: string; tabs: SheetTab[] }> {
  const sa = JSON.parse(Buffer.from(serviceAccountJsonB64, 'base64').toString('utf8'));
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const tokRes = await fetchImpl('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  if (!tokRes.ok) throw new Error(`Google token request failed (${tokRes.status})`);
  const { access_token } = (await tokRes.json()) as { access_token: string };
  const fields = 'properties(title),sheets(properties(title),data(rowData(values(userEnteredValue,effectiveValue,formattedValue))))';
  const res = await fetchImpl(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?includeGridData=true&fields=${encodeURIComponent(fields)}`, { headers: { Authorization: `Bearer ${access_token}` } });
  if (!res.ok) throw new Error(`Google Sheets API returned ${res.status}`);
  const body: any = await res.json();
  const tabs: SheetTab[] = (body.sheets ?? []).map((s: any) => ({
    name: s.properties.title,
    rows: (s.data?.[0]?.rowData ?? []).map((r: any) => (r.values ?? []).map((c: any): SheetCell => {
      const ev = c.effectiveValue ?? {};
      const formula = c.userEnteredValue?.formulaValue;
      if ('errorValue' in ev) return { v: c.formattedValue ?? '#ERROR', t: 'e', f: formula };
      if ('numberValue' in ev) return { v: ev.numberValue, t: 'n', f: formula };
      if ('boolValue' in ev) return { v: ev.boolValue, t: 'b', f: formula };
      if ('stringValue' in ev) return { v: ev.stringValue, t: 's', f: formula };
      return { v: c.formattedValue ?? null, f: formula };
    })),
  }));
  return { title: body.properties?.title ?? spreadsheetId, tabs };
}

const moneyJson = (m: Record<string, bigint | null | undefined>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v === null || v === undefined ? null : toDecimalString(v)]));

/** Store a tracker analysis. The previous import is deactivated (kept for audit). */
export async function storeTrackerImport(db: Queryable, tabs: SheetTab[], meta: { sourceName: string; spreadsheetId?: string; fileSha256?: string; userId: string }) {
  const runId = await startRun(db, 'TRACKER', 'IMPORT', meta.userId, { sourceName: meta.sourceName, spreadsheetId: meta.spreadsheetId });
  const analysis = analyzeTracker(tabs);
  await db.query('UPDATE tracker_imports SET active = FALSE WHERE active');
  const imp = await db.query(
    `INSERT INTO tracker_imports(sync_run_id, spreadsheet_id, source_name, file_sha256, imported_by, tabs) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [runId, meta.spreadsheetId ?? null, meta.sourceName, meta.fileSha256 ?? sha256(JSON.stringify(tabs)), meta.userId, JSON.stringify(analysis.tabs)],
  );
  const importId = imp.rows[0].id as string;
  for (const r of analysis.rows) {
    await db.query(
      `INSERT INTO tracker_rows(import_id, tab, role, row_number, ref, month_group, matter_number, client_name, reported_billing_type, mapped, money, dates, original)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [importId, r.tab, r.role, r.rowNumber, r.ref, r.monthGroup, r.matterNumber, r.clientName, r.billingType, JSON.stringify(r.mapped), JSON.stringify(moneyJson(r.money)), JSON.stringify(r.dates), JSON.stringify(r.original)],
    );
  }
  for (const i of analysis.issues) {
    await db.query(`INSERT INTO tracker_issues(import_id, code, tab, ref, matter_number, message, values) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [importId, i.code, i.tab, i.ref ?? null, i.matterNumber ?? null, i.message, i.values ? JSON.stringify(i.values) : null]);
  }
  const stats = { tabs: analysis.tabs.length, rows: analysis.rows.length, issues: analysis.issues.length };
  await finishRun(db, runId, 'SUCCEEDED', stats);
  return { importId, ...stats, tabSummary: analysis.tabs };
}
