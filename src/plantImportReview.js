import { normalizePlantTypeName } from "./plantImportWorkbook.js";

export const isExcluded = (row) => row.duplicate || row.errors.length > 0 || (row.existing && !row.existing_asset?.is_active);

const key = (value) => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();

export function isUnchangedExisting(row) {
  const existing = row.existing_asset;
  if (!row.existing || !existing?.is_active || isExcluded(row)) return false;
  const sameFields = ["serial_number", "machine_reg", "machine_identifier", "supplier", "plant_type"].every((field) =>
    (row[field] || null) === (existing[field] || null));
  const uploadedDivisions = new Set(row.division_names.map(key));
  const existingDivisions = new Set(existing.division_names.map(key));
  return sameFields && (row.description || row.asset_code) === existing.description &&
    uploadedDivisions.size === existingDivisions.size && [...uploadedDivisions].every((name) => existingDivisions.has(name));
}

export function hasInvalidEdit(row, decision) {
  return row.existing_asset?.is_active && decision?.enabled &&
    ["description", "serial_number", "machine_reg", "machine_identifier", "supplier", "plant_type"].some((field) =>
      !!row.existing_asset[field] && decision.fields[field]?.action === "edit" && !decision.fields[field].value.trim());
}

const hasDuplicateWarning = (row) => row.warnings.some((warning) => /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning));

export function machineryStatus(row, decision, conflictReviewed = false) {
  if (decision?.excluded) return "Skipped";
  if (isExcluded(row) || hasInvalidEdit(row, decision)) return "Error";
  if ((row.potential_matches.length && !decision?.enabled) || (hasDuplicateWarning(row) && !conflictReviewed && decision?.enabled)) return "Requires review";
  return decision?.enabled ? "Ready" : "Skipped";
}

export function machineryIssues(preview, rows, numericIds, decisions, reviewedConflicts = {}) {
  const numeric = new Set(numericIds.map((row) => row.row_number));
  const source = new Map(rows.map((row) => [row.row_number, row]));
  const groups = { numeric: [], missing: [], duplicates: [], other: [] };
  for (const row of preview) {
    if (decisions[row.row_number]?.excluded) continue;
    const input = source.get(row.row_number);
    if (numeric.has(row.row_number)) groups.numeric.push(row);
    if (!input?.asset_code) groups.missing.push(row);
    if (row.duplicate || (row.potential_matches.length && !decisions[row.row_number]?.enabled) ||
      (hasDuplicateWarning(row) && !reviewedConflicts[row.row_number] && decisions[row.row_number]?.enabled)) groups.duplicates.push(row);
    const groupedMessages = new Set((input?.input_errors || []).filter((error) =>
      numeric.has(row.row_number) && error.field === "asset_code" && /may have lost precision or formatting/.test(error.message)
    ).map((error) => error.message));
    if (row.errors.some((error) => !groupedMessages.has(error) && !(error === "Asset ID is required" && !input?.asset_code)) ||
      hasInvalidEdit(row, decisions[row.row_number]) ||
      (row.existing && !row.existing_asset?.is_active)) groups.other.push(row);
  }
  return groups;
}

export function confirmationSummary(preview, decisions, catalogues) {
  const result = { created: 0, updated: 0, unchanged: 0, excluded: 0, consolidated: 0, divisions: 0 };
  for (const row of preview) {
    const decision = decisions[row.row_number];
    if (decision?.consolidated) { result.consolidated++; continue; }
    if (decision?.excluded || isExcluded(row)) { result.excluded++; continue; }
    if (!decision?.enabled) {
      if (isUnchangedExisting(row)) result.unchanged++;
      else result.excluded++;
      continue;
    }
    if (!row.existing) { result.created++; continue; }
    const existing = row.existing_asset;
    const additions = decision.add_divisions
      ? new Set(row.division_names.filter((name) => !existing.division_names.some((old) => key(old) === key(name))).map(key)).size : 0;
    result.divisions += additions;
    const changed = ["description", "serial_number", "machine_reg", "machine_identifier", "supplier", "plant_type"].some((field) => {
      const choice = decision.fields[field] || { action: "retain" };
      if (!["accept", "edit"].includes(choice.action)) return false;
      let value = String(choice.action === "edit" ? choice.value : row[field] || "").trim();
      if (field === "supplier" || field === "plant_type") {
        const normalize = field === "plant_type" ? normalizePlantTypeName : key;
        const options = field === "supplier" ? catalogues.suppliers : catalogues.plantTypes;
        value = options.find((item) => normalize(item.name) === normalize(value))?.name || value;
      }
      if (field === "description" && !value) value = existing.asset_code;
      return (value || null) !== (existing[field] || null);
    });
    if (changed || additions) result.updated++;
    else result.unchanged++;
  }
  return result;
}

export function exclusionReasons(row, decision) {
  const reasons = [...row.errors];
  if (decision?.excluded) reasons.push("Excluded by administrator");
  if (row.duplicate) reasons.push("Duplicate Asset ID in this workbook");
  if (row.existing && !row.existing_asset?.is_active) reasons.push("Existing machinery is inactive");
  if (!isExcluded(row) && !decision?.enabled && !decision?.excluded) {
    reasons.push(row.potential_matches.length ? "Possible matching machinery needs review" : "Not selected for import");
  }
  return [...new Set(reasons)];
}
