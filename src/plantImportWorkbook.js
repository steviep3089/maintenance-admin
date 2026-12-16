import { Unzip, UnzipInflate, strFromU8, zipSync } from "fflate";

export const MAX_IMPORT_ROWS = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 16 * 1024 * 1024;
const headers = ["Asset ID", "Plant Description", "Serial Number", "Machine Reg", "Divisions"];
const descriptions = [
  "Mandatory. Enter the asset identifier as text, including any leading zeros.",
  "Optional. If blank, the Asset ID is used as the description.",
  "Optional. Enter as text to preserve leading zeros.",
  "Optional. Enter the machine registration as text.",
  "Mandatory. Enter existing division names, separated by commas for multiple divisions.",
];

export async function makePlantTemplate(divisions) {
  const { default: ExcelJS } = await import("exceljs-hardened");
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Maintenance Portal";
  const sheet = workbook.addWorksheet("Plant Import", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = headers.map((header, index) => ({
    header, key: `column${index}`, width: [22, 32, 24, 22, 38][index], style: { numFmt: "@" },
  }));
  sheet.getRow(1).height = 25;
  sheet.getRow(1).eachCell((cell, index) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D4ED8" } };
    cell.alignment = { vertical: "middle" };
    cell.note = descriptions[index - 1];
  });
  sheet.autoFilter = "A1:E1";

  const guide = workbook.addWorksheet("Guide");
  guide.columns = [{ width: 30 }, { width: 95 }];
  const rows = [
    ["Plant import guide", "Complete the Plant Import sheet only. This guide and its examples are never imported."],
    ["Required", "Asset ID and at least one existing division are required. The other fields are optional."],
    ["Identifiers", "Keep Asset ID and Serial Number as text. Numeric cells may lose leading zeros and are rejected."],
    ["Multiple divisions", "Enter machinery on ONE row, separating existing division names with commas."],
    ["Single division example", "000725 | Excavator | 0005730 | | Midlands"],
    ["Multiple division example", "000724 | Tandem roller | 0005729 | | Midlands, North, South"],
    ["Limits", "Use an .xlsx file up to 2 MB with no more than 500 data rows. Formulas are not allowed."],
    ["Review", "Upload the completed workbook and review the preview. Existing machinery is changed only when explicitly selected and confirmed."],
    ["Available divisions", "Division names are listed below. No new divisions are created by import."],
    ...divisions.map((division) => [division.name, ""]),
  ];
  rows.forEach((row) => guide.addRow(row));
  guide.getRow(1).font = { bold: true, size: 15, color: { argb: "FF1D4ED8" } };
  guide.getColumn(1).font = { bold: true };
  guide.eachRow((row) => { row.alignment = { wrapText: true, vertical: "top" }; row.height = 30; });
  return workbook.xlsx.writeBuffer();
}

function inspectZip(bytes) {
  let expanded = 0;
  let entries = 0;
  let worksheets = 0;
  let error;
  const contents = Object.create(null);
  const names = new Set();
  const unzip = new Unzip((file) => {
    entries += 1;
    if (entries > 1000) throw new Error("Workbook contains too many files.");
    if (file.name.startsWith("/") || file.name.includes("\\") ||
      file.name.split("/").some((part) => part === "." || part === "..") || names.has(file.name)) {
      throw new Error("Workbook contains invalid archive paths.");
    }
    names.add(file.name);
    if (/vbaProject\.bin$/i.test(file.name)) throw new Error("Macro-enabled workbooks are not supported.");
    const worksheet = /^xl\/worksheets\/[^/]+\.xml$/i.test(file.name);
    if (worksheet && ++worksheets > 20) throw new Error("Workbook contains too many worksheets.");
    const chunks = [];
    file.ondata = (err, chunk, final) => {
      if (err) { error = err; return; }
      expanded += chunk.length;
      if (expanded > MAX_EXPANDED_BYTES) throw new Error("Workbook expands beyond the allowed size.");
      chunks.push(chunk);
      if (final) {
        const content = new Uint8Array(chunks.reduce((sum, part) => sum + part.length, 0));
        let offset = 0;
        for (const part of chunks) { content.set(part, offset); offset += part.length; }
        if (worksheet) {
          const xml = strFromU8(content);
          const tags = xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?(?:row|c|dimension)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi);
          for (const [tag] of tags) {
            const reference = tag.match(/\b(?:r|ref)\s*=\s*["']([^"']+)["']/i)?.[1];
            if (!reference) continue;
            if (reference.includes("&")) throw new Error("Workbook contains an invalid worksheet reference.");
            for (const cell of reference.matchAll(/([A-Za-z]+)?(\d+)/g)) {
              if (Number(cell[2]) > 1000 || (cell[1] && cell[1].length > 2)) {
                throw new Error("Workbook contains an out-of-range worksheet reference.");
              }
            }
          }
        }
        contents[file.name] = content;
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    unzip.push(bytes.subarray(offset, offset + 4096), offset + 4096 >= bytes.length);
    if (error) throw new Error("The workbook archive is invalid or expands beyond the allowed size.");
  }
  if (!entries) throw new Error("The workbook archive is empty or invalid.");
  if (Object.keys(contents).length !== entries) throw new Error("The workbook archive is incomplete.");
  return zipSync(contents, { level: 0 });
}

export async function readPlantWorkbook(file) {
  if (!file.name.toLowerCase().endsWith(".xlsx")) throw new Error("Choose an .xlsx workbook.");
  if (!file.size || file.size > MAX_FILE_BYTES) throw new Error("The workbook must be no larger than 2 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new Error("The selected file is not a valid .xlsx workbook.");
  }
  const safeBytes = inspectZip(bytes);
  const { default: ExcelJS } = await import("exceljs-hardened");
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(safeBytes);
  } catch {
    throw new Error("The workbook could not be read. Use the downloaded template.");
  }
  const sheet = workbook.getWorksheet("Plant Import");
  if (!sheet) throw new Error('The workbook must contain a "Plant Import" worksheet.');
  if (sheet.rowCount > MAX_IMPORT_ROWS + 1 || sheet.columnCount > headers.length) {
    throw new Error(`Use no more than ${MAX_IMPORT_ROWS} data rows and the five template columns.`);
  }
  headers.forEach((header, index) => {
    if (sheet.getRow(1).getCell(index + 1).value !== header) {
      throw new Error(`Invalid heading in column ${index + 1}. Use the downloaded template.`);
    }
  });

  const rows = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const values = headers.map((_, index) => {
      const cell = row.getCell(index + 1);
      if (cell.formula || cell.sharedFormula) throw new Error(`Row ${rowNumber}: formulas are not allowed.`);
      if (cell.value == null) return "";
      if (typeof cell.value !== "string") {
        throw new Error(`Row ${rowNumber}: ${headers[index]} must be text; numeric identifiers can lose leading zeros.`);
      }
      return cell.value.trim();
    });
    if (values.every((value) => !value)) continue;
    rows.push({
      row_number: rowNumber, asset_code: values[0], description: values[1],
      serial_number: values[2], machine_reg: values[3], divisions: values[4],
    });
  }
  if (!rows.length) throw new Error("The Plant Import sheet contains no records.");
  return rows;
}

export function downloadBlob(data, filename, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[\s]*[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function makeErrorReport(rows) {
  return [
    ["Excel row", "Asset ID", "Issues", "Warnings"],
    ...rows.map((row) => [
      row.row_number, row.asset_code,
      [...row.errors, ...(row.existing ? ["Asset ID already exists"] : []),
        ...(row.duplicate ? ["Duplicate Asset ID in workbook"] : [])].join("; "),
      row.warnings.join("; "),
    ]),
  ].map((row) => row.map(csvCell).join(",")).join("\r\n");
}

export function makeReconciliationReport(results, preview, sourceRows) {
  if (!preview) {
    const summary = summarizeReconciliation(results);
    const first = results[0] || {};
    return [
      ["Import reference", first.batch_id, "Recorded at", first.recorded_at, "Administrator ID", first.actor_id],
      ["Rows reviewed", summary.reviewed, "Created", summary.created, "Updated", summary.updated],
      ["Additional divisions", summary.divisions, "Exact duplicates skipped", summary.duplicates, "Excluded", summary.excluded],
      ["Field decisions disregarded", summary.disregarded, "Field decisions retained", summary.retained],
      ...reportRows(results),
    ].map((row) => row.map(csvCell).join(",")).join("\r\n");
  }
  const outcomes = new Map(results.map((result) => [result.row_number, result]));
  const sources = new Map(sourceRows.map((row) => [row.row_number, row]));
  return [
    ["Excel row", "Uploaded Asset ID", "Matched Asset ID", "Outcome", "Batch ID", "Recorded at", "Actor ID", "Before", "After", "Field decisions", "Issues"],
    ...preview.map((row) => {
      const result = outcomes.get(row.row_number);
      return [
        row.row_number, sources.get(row.row_number)?.original_asset_code || row.asset_code,
        result?.asset_code || row.asset_code, result?.outcome || "Excluded",
        result?.batch_id || "", result?.recorded_at || "", result?.actor_id || "",
        result?.before ? JSON.stringify(result.before) : "",
        result?.after ? JSON.stringify(result.after) : "",
        result?.decisions ? JSON.stringify(result.decisions) : "",
        [...row.errors, ...row.warnings, ...(row.duplicate ? ["Duplicate Asset ID in workbook"] : [])].join("; "),
      ];
    }),
  ].map((row) => row.map(csvCell).join(",")).join("\r\n");
}

export function summarizeReconciliation(report) {
  const countAction = (action) => report.filter((row) => row.outcome === "reconciled" || row.outcome === "unchanged").reduce((total, row) => total +
    Object.values(row.decisions || {}).filter((decision) => decision?.action === action).length, 0);
  return {
    reviewed: report.length,
    created: report.filter((row) => row.outcome === "created").length,
    updated: report.filter((row) => row.outcome === "reconciled").length,
    divisions: report.reduce((total, row) => total + (row.outcome === "created"
      ? Math.max(0, (row.after?.division_names?.length || 0) - 1)
      : (row.after?.added_division_names?.length || 0)), 0),
    duplicates: report.filter((row) => row.outcome === "exact_duplicate").length,
    excluded: report.filter((row) => row.outcome === "excluded").length,
    disregarded: countAction("disregard"),
    retained: countAction("retain"),
  };
}

function reportRows(report) {
  return [
    ["Excel row", "Uploaded Asset ID", "Matched Asset ID", "Outcome", "Import reference", "Recorded at", "Administrator ID",
      "Uploaded values", "Previous values", "Replacement values", "Field decisions", "Reasons"],
    ...report.map((row) => [
      row.row_number, row.uploaded_asset_code, row.asset_code, row.outcome, row.batch_id, row.recorded_at, row.actor_id,
      row.uploaded ? JSON.stringify(row.uploaded) : "",
      row.before ? JSON.stringify(row.before) : "", row.after ? JSON.stringify(row.after) : "",
      row.decisions ? JSON.stringify(row.decisions) : "", (row.reasons || []).join("; "),
    ]),
  ];
}

export async function makeReconciliationWorkbook(history) {
  const { default: ExcelJS } = await import("exceljs-hardened");
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Reconciliation report", { views: [{ state: "frozen", ySplit: 5 }] });
  const summary = summarizeReconciliation(history.report);
  sheet.addRow(["Import reference", history.reference, "Recorded at", history.occurred_at, "Administrator ID", history.actor_id]);
  sheet.addRow(["Rows reviewed", String(summary.reviewed), "Created", String(summary.created), "Updated", String(summary.updated)]);
  sheet.addRow(["Additional divisions", String(summary.divisions), "Exact duplicates skipped", String(summary.duplicates), "Excluded", String(summary.excluded)]);
  sheet.addRow(["Field decisions disregarded", String(summary.disregarded), "Field decisions retained", String(summary.retained)]);
  reportRows(history.report).forEach((row) => sheet.addRow(row.map((value) => String(value ?? ""))));
  sheet.columns.forEach((column) => { column.width = 25; column.numFmt = "@"; });
  sheet.getRow(5).font = { bold: true };
  sheet.autoFilter = `A5:L${Math.max(5, sheet.rowCount)}`;
  return workbook.xlsx.writeBuffer();
}
