import { Unzip, UnzipInflate, strFromU8, zipSync } from "fflate";
import { PlantImportValidationError } from "./plantImportErrors.js";

export const MAX_IMPORT_ROWS = 500;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 16 * 1024 * 1024;
const headers = ["Asset ID", "Plant Description", "Serial Number", "Machine Reg", "Divisions", "Supplier", "Plant Type"];
const descriptions = [
  "Mandatory. Enter the asset identifier as text, including any leading zeros.",
  "Optional. If blank, the Asset ID is used as the description.",
  "Optional. Enter as text to preserve leading zeros.",
  "Optional. Enter the machine registration as text.",
  "Mandatory. Enter existing division names, separated by commas for multiple divisions.",
  "Optional. Enter the supplier name.",
  "Optional. Enter the plant type, independently of the description.",
];

export async function makePlantTemplate(divisions) {
  const { default: ExcelJS } = await import("exceljs-hardened");
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Maintenance Portal";
  const sheet = workbook.addWorksheet("Plant Import", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = headers.map((header, index) => ({
    header, key: `column${index}`, width: [22, 32, 24, 22, 38, 28, 24][index], style: { numFmt: "@" },
  }));
  sheet.getRow(1).height = 25;
  sheet.getRow(1).eachCell((cell, index) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1D4ED8" } };
    cell.alignment = { vertical: "middle" };
    cell.note = descriptions[index - 1];
  });
  sheet.autoFilter = "A1:G1";

  const guide = workbook.addWorksheet("Guide");
  guide.columns = [{ width: 30 }, { width: 95 }];
  const rows = [
    ["Plant import guide", "Complete the Plant Import sheet only. This guide and its examples are never imported."],
    ["Required", "Asset ID and at least one existing division are required. The other fields are optional."],
    ["Identifiers", "Prefer text for identifiers. Check numeric cells against the original: Excel may already have removed leading zeros or digits."],
    ["Multiple divisions", "Enter machinery on ONE row, separating existing division names with commas."],
    ["Single division example", "000725 | Mini excavator | 0005730 | | Midlands | Internal | Excavator"],
    ["Multiple division example", "000724 | Tandem roller | 0005729 | | Midlands, North, South | Clee Hill Plant Ltd | Roller"],
    ["Limits", "Use an .xlsx file up to 2 MB with no more than 500 data rows within the first 1,000 worksheet rows. Formulas are not allowed."],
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
    if (entries > 1000) throw new PlantImportValidationError("The workbook contains too many files. Use a smaller workbook or the template.");
    if (file.name.startsWith("/") || file.name.includes("\\") ||
      file.name.split("/").some((part) => part === "." || part === "..") || names.has(file.name)) {
      throw new PlantImportValidationError("This workbook cannot be imported safely. Save a new .xlsx file or use the template.");
    }
    names.add(file.name);
    if (/vbaProject\.bin$/i.test(file.name)) throw new PlantImportValidationError("Macro-enabled workbooks are not supported. Save a copy without macros.");
    const worksheet = /^xl\/worksheets\/[^/]+\.xml$/i.test(file.name);
    if (worksheet && ++worksheets > 20) throw new PlantImportValidationError("The workbook has more than 20 worksheets. Remove unneeded worksheets and try again.");
    const chunks = [];
    file.ondata = (err, chunk, final) => {
      if (err) { error = err; return; }
      expanded += chunk.length;
      if (expanded > MAX_EXPANDED_BYTES) throw new PlantImportValidationError("The workbook is too large to open safely. Use a smaller workbook.");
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
            if (reference.includes("&")) throw new PlantImportValidationError("The workbook contains an invalid worksheet reference. Save a new copy or use the template.");
            for (const cell of reference.matchAll(/([A-Za-z]+)?(\d+)/g)) {
              if (Number(cell[2]) > 1000 || (cell[1] && cell[1].length > 2)) {
                throw new PlantImportValidationError("Keep the worksheet within the first 1,000 rows and 50 columns, then try again.");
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
    if (error) throw new PlantImportValidationError("The workbook cannot be opened safely. Save it again as an .xlsx file or use the template.");
  }
  if (!entries) throw new PlantImportValidationError("The workbook is empty or invalid. Save it again as an .xlsx file or use the template.");
  if (Object.keys(contents).length !== entries) throw new PlantImportValidationError("The workbook is incomplete. Save it again as an .xlsx file or use the template.");
  return zipSync(contents, { level: 0 });
}

function decimalText(value) {
  const text = String(value);
  if (!/[eE]/.test(text)) return text;
  const [, sign, whole, fraction = "", exponent] = text.match(/^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i);
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

function importCell(cell, field, heading) {
  if (cell.formula || cell.sharedFormula) throw new PlantImportValidationError(`Row ${cell.row}: formulas are not allowed. Replace them with values before uploading.`);
  if (cell.value == null) return { value: "" };
  if (typeof cell.value === "string") return { value: cell.value.trim() };
  if (typeof cell.value !== "number" || !Number.isFinite(cell.value)) {
    return { value: "", error: { field, message: `${heading} has an unsupported cell value; enter it as text.` } };
  }
  const value = cell.value;
  const raw = decimalText(value);
  const format = cell.numFmt || "General";
  const simpleFormat = /^(0+)(?:\.(0+))?$/.exec(format);
  let formatted = raw;
  let unreliable = raw.replace(/[-.]/g, "").replace(/^0+/, "").length > 15 ||
    format === "General" || format === "@";
  if (simpleFormat) {
    const decimals = simpleFormat[2]?.length || 0;
    if (simpleFormat[1].length > 200 || decimals > 15 || Math.abs(value) >= 1e21) {
      unreliable = true;
    } else {
      const fixed = value.toFixed(decimals);
      if (Number(fixed) !== value) unreliable = true;
      else {
        const negative = fixed.startsWith("-");
        const [integer, fractional] = (negative ? fixed.slice(1) : fixed).split(".");
        formatted = `${negative ? "-" : ""}${integer.padStart(simpleFormat[1].length, "0")}${fractional === undefined ? "" : `.${fractional}`}`;
      }
    }
  } else if (format !== "General" && format !== "@") {
    unreliable = true;
  }
  if (!Number.isSafeInteger(value) && Number.isInteger(value)) unreliable = true;
  return unreliable
    ? { value: formatted, error: { field, message: `${heading} may have lost precision or formatting; check and confirm the value.` } }
    : { value: formatted };
}

const importFields = ["asset_code", "description", "serial_number", "machine_reg", "divisions", "supplier", "plant_type"];
const aliases = {
  "asset id": "asset_code", "plant description": "description", "serial number": "serial_number",
  "machine reg": "machine_reg", "machine registration": "machine_reg", "divisions": "divisions",
  "region": "divisions", "supplier": "supplier", "plant type": "plant_type", "plant": "plant_type",
};
const ignoredHeading = /^(?:order\s*type|business|gang|employee|name|driver|operator|operative|staff|worker|person)(?:\b|$)/i;

export async function readPlantRegister(file, sheetName) {
  if (!file.name.toLowerCase().endsWith(".xlsx")) throw new PlantImportValidationError("Choose an .xlsx workbook.");
  if (!file.size || file.size > MAX_FILE_BYTES) throw new PlantImportValidationError("Choose a non-empty workbook no larger than 2 MB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new PlantImportValidationError("The selected file is not a valid .xlsx workbook. Save it again as .xlsx or use the template.");
  }
  const safeBytes = inspectZip(bytes);
  const { default: ExcelJS } = await import("exceljs-hardened");
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(safeBytes);
  } catch {
    throw new PlantImportValidationError("The workbook could not be read. Save it again as .xlsx or use the downloaded template.");
  }
  const sheets = workbook.worksheets.filter((candidate) =>
    candidate.name.toLowerCase() !== "guide" && candidate.state === "visible"
  );
  const sheet = sheetName ? sheets.find((candidate) => candidate.name === sheetName)
    : sheets.find((candidate) => candidate.name === "Plant Import") || sheets[0];
  if (!sheet) throw new PlantImportValidationError("The workbook contains no available import worksheet. Add a visible worksheet and try again.");
  if (sheet.rowCount > 1000 || sheet.columnCount > 50) {
    throw new PlantImportValidationError("Use a worksheet within the first 1,000 rows and 50 columns.");
  }
  for (let rowNumber = 1; rowNumber <= sheet.rowCount; rowNumber++) {
    for (let column = 1; column <= sheet.columnCount; column++) {
      const cell = sheet.getRow(rowNumber).getCell(column);
      if (cell.formula || cell.sharedFormula) throw new PlantImportValidationError(`Row ${rowNumber}: formulas are not allowed. Replace them with values before uploading.`);
    }
  }
  const columns = Array.from({ length: sheet.columnCount }, (_, index) => {
    const cell = sheet.getRow(1).getCell(index + 1);
    const name = typeof cell.value === "string" ? cell.value.trim() : "";
    return { index: index + 1, name, ignored: !name || ignoredHeading.test(name) };
  });
  const mapping = Object.fromEntries(importFields.map((field) => [field, ""]));
  const ambiguousFields = [];
  for (const field of importFields) {
    const matches = columns.filter((column) => !column.ignored && aliases[column.name.toLowerCase()] === field);
    if (matches.length === 1) mapping[field] = String(matches[0].index);
    if (matches.length > 1) ambiguousFields.push(field);
  }
  return { sheet, sheetNames: sheets.map((item) => item.name), columns, mapping, ambiguousFields };
}

function normalizeDivisionName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeSupplierName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function mappedValueGroups(register, mapping, field) {
  const column = register.columns.find((item) => String(item.index) === mapping[field] && !item.ignored);
  if (!column) return [];
  const values = new Map();
  for (let rowNumber = 2; rowNumber <= register.sheet.rowCount; rowNumber++) {
    const cell = register.sheet.getRow(rowNumber).getCell(column.index);
    if (typeof cell.value !== "string") continue;
    const parts = field === "divisions" ? cell.value.split(",") : [cell.value];
    const rowKeys = new Set();
    for (const part of parts) {
      const name = part.trim().replace(/\s+/g, " ");
      if (!name) continue;
      const key = field === "plant_type" ? normalizePlantTypeName(name)
        : field === "supplier" ? normalizeSupplierName(name) : normalizeDivisionName(name);
      if (rowKeys.has(key)) continue;
      rowKeys.add(key);
      const group = values.get(key) || { name, count: 0 };
      group.count += 1;
      values.set(key, group);
    }
  }
  return [...values.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function regionValues(register, mapping) {
  return mappedValueGroups(register, mapping, "divisions").map((group) => group.name);
}

export function normalizePlantTypeName(value) {
  return String(value || "").toLowerCase().replace(/[_/]+/g, " ").replace(/\s+/g, " ").trim();
}

export function columnSamples(register, index) {
  const column = register.columns.find((item) => String(item.index) === index && !item.ignored);
  if (!column) return [];
  const samples = [];
  for (let rowNumber = 2; rowNumber <= register.sheet.rowCount && samples.length < 3; rowNumber++) {
    const cell = importCell(register.sheet.getRow(rowNumber).getCell(column.index), "sample", column.name);
    if (cell.value || cell.error) samples.push(cell.error ? `${cell.value || "(unsupported)"} (review)` : cell.value);
  }
  return samples;
}

export function mapPlantRegister(register, mapping, regions = {}) {
  const selected = Object.values(mapping).filter(Boolean);
  if (!mapping.asset_code || !mapping.divisions) throw new PlantImportValidationError("Map Asset ID and divisions before continuing.");
  if (new Set(selected).size !== selected.length) throw new PlantImportValidationError("Each source column can only be mapped once. Choose a different column for each field.");
  for (const index of selected) {
    if (!register.columns.some((column) => String(column.index) === index && !column.ignored)) {
      throw new PlantImportValidationError("Ignored or unknown columns cannot be imported. Choose a named column instead.");
    }
  }
  for (const [field, index] of Object.entries(mapping)) {
    const column = register.columns.find((item) => String(item.index) === index);
    if (column?.name.toLowerCase() === "machine" && !["machine_reg", "serial_number"].includes(field)) {
      throw new PlantImportValidationError("Machine can only be mapped to registration or serial number.");
    }
  }
  const regionColumn = register.columns.find((column) => String(column.index) === mapping.divisions);
  const rows = [];
  for (let rowNumber = 2; rowNumber <= register.sheet.rowCount; rowNumber++) {
    const source = register.sheet.getRow(rowNumber);
    const result = { row_number: rowNumber };
    const errors = [];
    for (let index = 0; index < importFields.length; index++) {
      const field = importFields[index];
      const cell = mapping[field] ? importCell(source.getCell(Number(mapping[field])), field, headers[index]) : { value: "" };
      result[field] = cell.value;
      if (cell.error) errors.push(cell.error);
    }
    if (result.divisions && (regionColumn?.name.toLowerCase() !== "divisions" || Object.keys(regions).length > 0)) {
      const names = result.divisions.split(",").map((name) => name.trim()).filter(Boolean);
      const lookup = (name) => Object.entries(regions).find(([key]) => normalizeDivisionName(key) === normalizeDivisionName(name));
      const unmapped = names.filter((name) => !lookup(name));
      const disregarded = names.filter((name) => {
        const found = lookup(name);
        return found && found[1] == null;
      });
      if (unmapped.length) errors.push({ field: "divisions", message: `Unmapped region: ${unmapped.join(", ")}` });
      if (disregarded.length) errors.push({ field: "divisions", message: `Region decision deferred or disregarded: ${disregarded.join(", ")}` });
      const resolved = [];
      const seen = new Set();
      for (const name of names) {
        const target = lookup(name)?.[1];
        if (!target) continue;
        const key = normalizeDivisionName(target);
        if (!seen.has(key)) { seen.add(key); resolved.push(target); }
      }
      result.divisions = resolved.join(", ");
    }
    if (result.machine_reg && (/^\d{7,}$/.test(result.machine_reg) || /^[a-z0-9]{10,}$/i.test(result.machine_reg))) {
      errors.push({ field: "machine_reg", message: "Machine Reg value may be a serial number; review its destination." });
    }
    if (importFields.every((field) => !result[field]) && !errors.length) continue;
    if (errors.length) result.input_errors = errors;
    rows.push(result);
    if (rows.length > MAX_IMPORT_ROWS) throw new PlantImportValidationError(`Use no more than ${MAX_IMPORT_ROWS} data rows.`);
  }
  if (!rows.length) throw new PlantImportValidationError("The selected columns contain no records. Check the worksheet and column mappings.");
  return rows;
}

export function groupedNumericAssetIds(register, mapping, rows) {
  const column = register.columns.find((item) => String(item.index) === mapping.asset_code);
  if (!column) return [];
  const flaggedRows = new Set(rows.filter((row) => row.input_errors?.some((error) =>
    error.field === "asset_code" && /may have lost precision or formatting/.test(error.message)
  )).map((row) => row.row_number));
  const result = [];
  for (const rowNumber of flaggedRows) {
    const cell = register.sheet.getRow(rowNumber).getCell(column.index);
    if (typeof cell.value !== "number" || !Number.isFinite(cell.value)) continue;
    const digits = decimalText(cell.value).replace(/\D/g, "").replace(/^0+/, "").length;
    const decimal = decimalText(cell.value).split(".")[1] || "";
    if (digits > 15 || decimal.length > 15 || (Number.isInteger(cell.value) && !Number.isSafeInteger(cell.value))) continue;
    const format = cell.numFmt || "General";
    const simpleFormat = /^(0+)(?:\.(0+))?$/.exec(format);
    if (format !== "General" && format !== "@" && !simpleFormat) continue;
    if (simpleFormat) {
      const integerPlaces = simpleFormat[1].length;
      const decimalPlaces = simpleFormat[2]?.length || 0;
      if (integerPlaces > 200 || decimalPlaces > 15 || Math.abs(cell.value) >= 1e21 ||
        Number(cell.value.toFixed(decimalPlaces)) !== cell.value) continue;
    }
    const parsed = importCell(cell, "asset_code", "Asset ID");
    if (parsed.error?.field === "asset_code") result.push({ row_number: rowNumber, value: parsed.value });
  }
  return result.sort((left, right) => left.row_number - right.row_number);
}

const possibleSerialMessage = "Machine Reg value may be a serial number; review its destination.";

export function groupedMachineValueRows(rows) {
  return rows.filter((row) => row.input_errors?.some((error) =>
    error.field === "machine_reg" && error.message === possibleSerialMessage));
}

export function applyMachineValueDecisions(rows, choices) {
  return rows.map((row) => {
    const choice = choices[row.row_number];
    if (!choice) return row;
    if (!["serial", "registration"].includes(choice) || !groupedMachineValueRows([row]).length) {
      throw new PlantImportValidationError(`Row ${row.row_number} is not available for grouped machine value review. Review it individually.`);
    }
    if (choice === "serial" && row.serial_number) throw new PlantImportValidationError(`Row ${row.row_number} already has a serial number. Review it individually.`);
    return {
      ...row,
      serial_number: choice === "serial" ? row.machine_reg : row.serial_number,
      machine_reg: choice === "serial" ? "" : row.machine_reg,
      input_errors: row.input_errors.filter((error) =>
        error.field !== "machine_reg" || error.message !== possibleSerialMessage),
    };
  });
}

export async function readPlantWorkbook(file) {
  const register = await readPlantRegister(file);
  if (register.sheet.name !== "Plant Import" || headers.slice(0, 5).some((header, index) => register.columns[index]?.name !== header)) {
    throw new PlantImportValidationError("Invalid heading in template. Use the original template headings.");
  }
  return mapPlantRegister(register, register.mapping);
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

function reconciliationRows(reconciliation = {}) {
  const headings = ["Entity", "Incoming name", "Affected rows", "Decision", "Target / proposed name", "Applied", "Suggested name", "Suggestion reason", "Similar names reviewed"];
  const rows = Object.entries({ regions: "Region / division", suppliers: "Supplier", plant_types: "Plant type" })
    .flatMap(([kind, label]) => (reconciliation[kind] || []).map((item) => [
      label, item.source, item.affected_rows, item.action,
      item.action === "link" ? item.target_name : item.new_name || "",
      item.applied ? "Yes" : "No", item.suggested_name || "", item.suggestion_reason || "",
      (item.similar_matches || []).join("; "),
    ]));
  return [headings, ...rows];
}

export function makeReconciliationReport(results, preview, sourceRows, reconciliation) {
  if (!preview) {
    const summary = summarizeReconciliation(results);
    const first = results[0] || {};
    return [
      ["Import reference", first.batch_id, "Recorded at", first.recorded_at, "Administrator ID", first.actor_id],
      ["Rows reviewed", summary.reviewed, "Created", summary.created, "Updated", summary.updated],
      ["Additional divisions", summary.divisions, "Exact duplicates skipped", summary.duplicates, "Excluded", summary.excluded],
      ["Field decisions disregarded", summary.disregarded, "Field decisions retained", summary.retained],
      ...reconciliationRows(reconciliation),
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
  if (history.reconciliation) {
    const decisions = workbook.addWorksheet("Structure reconciliation", { views: [{ state: "frozen", ySplit: 1 }] });
    reconciliationRows(history.reconciliation).forEach((row) => decisions.addRow(row.map((value) => String(value ?? ""))));
    decisions.columns.forEach((column) => { column.width = 28; column.numFmt = "@"; });
    decisions.getRow(1).font = { bold: true };
    decisions.autoFilter = `A1:I${Math.max(1, decisions.rowCount)}`;
  }
  return workbook.xlsx.writeBuffer();
}
