import { createHash } from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { addExact } from '../shared/dataset-summary.js';
import { normalizeCalendarPeriod } from '../shared/calendar-period.js';
import { runPartitionedReport } from '../shared/partitioned-report.js';

const exact = value => addExact('0', String(value));

function moneyCell(value) {
  if (value === null) return null;
  const normalized = exact(value);
  const digits = normalized.replace(/[^0-9]/g, '').replace(/^0+|0+$/g, '');
  const number = Number(normalized);
  if (digits.length > 15 || !Number.isFinite(number) || exact(number) !== normalized) {
    throw new Error('Amount cannot be represented without precision loss in Excel');
  }
  return number;
}

async function verifySheetNames(file, sheets) {
  // Read one month's compressed package and extract only the workbook manifest.
  const zip = await JSZip.loadAsync(await readFile(file));
  const xml = await zip.file('xl/workbook.xml')?.async('string');
  const decode = value => value.replace(/&(amp|lt|gt|quot|apos);/g,
    (_, entity) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity]);
  const names = [...(xml ?? '').matchAll(/<sheet\b[^>]*\bname="([^"]+)"/g)].map(match => decode(match[1]));
  if (names.length !== sheets.length || names.some((name, index) => name !== sheets[index].name)) {
    throw new Error('Workbook template sheet name or order mismatch');
  }
}

function tally(columns) {
  return {
    rows: 0,
    amounts: Object.fromEntries(columns.filter(c => c.amount).map(c => [c.label, { sum: '0', blanks: 0 }])),
  };
}

function countCells(result, columns, cells) {
  result.rows++;
  for (const [index, column] of columns.entries()) {
    if (!column.amount) continue;
    const amount = result.amounts[column.label];
    const value = cells[index];
    if (value === null || value === undefined) amount.blanks++;
    else amount.sum = addExact(amount.sum, String(value));
  }
}

function sameTotals(actual, expected) {
  return expected && actual.rows === expected.rows &&
    Object.keys(actual.amounts).length === Object.keys(expected.amounts ?? {}).length &&
    Object.entries(actual.amounts).every(([label, amount]) =>
      amount.sum === exact(expected.amounts?.[label]?.sum) && amount.blanks === expected.amounts[label].blanks);
}

// For saved data only. A caller supplies the exact template mapping and independently
// reconciled totals. Nothing here reads or queries a live data source.
export async function exportPartitionedWorkbook({ store, directory, plan, check = async () => {} }) {
  const { months, sheets, expected } = plan;
  if (!Array.isArray(months) || !months.length || months.some(m => !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(m)) ||
      !Array.isArray(sheets) || !sheets.length || !expected || new Set(sheets.map(s => s.name.toLowerCase())).size !== sheets.length) {
    throw new Error('Invalid monthly workbook configuration');
  }
  const sources = [];
  for (const sheet of sheets) {
    await check();
    if (!sheet.name || sheet.name.length > 31 || /[\\/:?*\[\]]/.test(sheet.name) ||
        !sheet.columns?.length || new Set(sheet.columns.map(c => c.label)).size !== sheet.columns.length ||
        sheet.columns.some(c => !c.label || !c.field)) throw new Error('Invalid sheet fields');
    const { d: source } = await store.manifest(sheet.datasetRef, false);
    if (source.dataHash !== sheet.dataHash ||
        [sheet.periodColumn, ...sheet.columns.map(c => c.field)].some(c => !source.data.columns.includes(c))) {
      throw new Error('Saved workbook source columns or digest do not match the plan');
    }
    sources.push(source.dataHash);
  }
  for (const month of months) {
    for (const sheet of sheets) {
      const evidence = expected[month]?.[sheet.name];
      if (typeof evidence?.evidence !== 'string' || !evidence.evidence.trim() || !Number.isSafeInteger(evidence.rows) ||
          evidence.rows < 0 || Object.keys(evidence.amounts ?? {}).length !== sheet.columns.filter(c => c.amount).length ||
          sheet.columns.some(c => c.amount && (!Number.isSafeInteger(evidence.amounts?.[c.label]?.blanks) ||
            evidence.amounts[c.label].blanks < 0 || evidence.amounts[c.label].blanks > evidence.rows ||
            exact(evidence.amounts[c.label].sum) !== evidence.amounts[c.label].sum))) {
        throw new Error('Missing independently verified totals for ' + month + ' / ' + sheet.name);
      }
    }
  }
  const fingerprint = createHash('sha256').update(JSON.stringify({ version: 1, plan, sources })).digest('hex');
  const totals = new Map();
  return runPartitionedReport({
    directory: path.resolve(directory), keys: months, fingerprint, check,
    async build({ key, file }) {
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useSharedStrings: false });
      const observed = {};
      try {
        for (const sheet of sheets) {
          const worksheet = workbook.addWorksheet(sheet.name);
          worksheet.addRow(sheet.columns.map(c => c.label)).commit();
          const count = tally(sheet.columns);
          const source = await store.openRows(sheet.datasetRef, { check });
          for await (const row of source.rows()) {
            if (normalizeCalendarPeriod(row[sheet.periodColumn], 'month') !== key) continue;
            const cells = sheet.columns.map(c => {
              if (!Object.hasOwn(row, c.field)) throw new Error('Missing field in saved report row');
              const value = row[c.field];
              if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
                throw new Error('Only scalar cells may be included in the report');
              }
              if (typeof value === 'string' && value.length > 32767) throw new Error('Text exceeds the Excel cell limit; preserve the full text in the report plan');
              return c.amount ? moneyCell(value) : value;
            });
            countCells(count, sheet.columns, cells);
            worksheet.addRow(cells).commit();
          }
          if (!sameTotals(count, expected[key][sheet.name])) throw new Error('Source reconciliation failed: ' + key + ' / ' + sheet.name);
          worksheet.commit();
          observed[sheet.name] = count;
        }
        await workbook.commit();
        totals.set(key, observed);
      } catch (error) {
        workbook.stream.destroy();
        throw error;
      }
    },
    async verify({ key, file }) {
      await verifySheetNames(file, sheets);
      const workbook = new ExcelJS.stream.xlsx.WorkbookReader(file, { sharedStrings: 'cache', styles: 'ignore', hyperlinks: 'ignore' });
      const observed = {};
      let index = 0;
      for await (const worksheet of workbook) {
        const sheet = sheets[index++];
        if (!sheet || Number(worksheet.id) !== index) throw new Error('Unexpected workbook sheet');
        const counts = tally(sheet.columns);
        let headerSeen = false;
        for await (const row of worksheet) {
          const cells = sheet.columns.map((_, i) => row.getCell(i + 1).value);
          if (row.number === 1) {
            headerSeen = true;
            if (sheet.columns.some((c, i) => c.label !== cells[i])) throw new Error('Workbook template header mismatch');
          } else {
            countCells(counts, sheet.columns, cells);
          }
        }
        if (!headerSeen || !sameTotals(counts, expected[key][sheet.name]) ||
            !sameTotals(counts, totals.get(key)?.[sheet.name])) throw new Error('Workbook reconciliation failed: ' + key + ' / ' + sheet.name);
        observed[sheet.name] = counts;
      }
      if (index !== sheets.length) throw new Error('Workbook template sheet missing');
      totals.delete(key);
      return { passed: true, sheets: observed };
    },
  });
}
