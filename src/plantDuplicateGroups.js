import { PlantImportValidationError } from "./plantImportErrors.js";

const identifierFields = ["machine_identifier", "machine_reg", "serial_number"];
const comparedFields = ["asset_code", "description", ...identifierFields, "supplier", "plant_type", "divisions"];
const idKey = (value) => String(value || "").trim().toLowerCase();
const identifierKey = (value) => idKey(value).replace(/\s+/g, "");
const trimSpaces = (value) => String(value ?? "").replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, "");
function comparableValue(field, value) {
  const text = trimSpaces(value);
  if (field === "asset_code") return text.toLowerCase();
  if (field === "description") {
    const collapsed = text.replace(/ {2,}/g, " ");
    return collapsed.length > 1 ? trimSpaces(collapsed.replace(/\.$/, "")) : collapsed;
  }
  return text;
}

function databaseRow(asset) {
  return {
    asset_code: asset.asset_code || "",
    description: asset.description ?? asset.display_name ?? "",
    machine_identifier: asset.machine_identifier || "",
    machine_reg: asset.machine_reg || "",
    serial_number: asset.serial_number || "",
    supplier: asset.supplier || "",
    plant_type: asset.plant_type || "",
    divisions: (asset.division_names || []).join(", "),
  };
}

function comparable(row, field, rawRows) {
  const raw = rawRows?.get(row.row_number);
  if (raw && Object.prototype.hasOwnProperty.call(raw, field)) return String(raw[field] ?? "");
  return String(row[field] || "");
}

export function duplicateGroups(rows, preview, assets = [], rawRows = new Map()) {
  const nodes = rows.map((row) => ({ kind: "spreadsheet", key: `row:${row.row_number}`, row }));
  const candidates = new Map();
  for (const asset of assets) {
    if (asset.is_active) candidates.set(asset.id, asset);
  }

  for (const item of preview) {
    if (item.existing_asset?.is_active) candidates.set(item.existing_asset.id, item.existing_asset);
  }
  for (const asset of candidates.values()) {
    nodes.push({ kind: "existing", key: `asset:${asset.id}`, row: databaseRow(asset), asset });
  }
  const parents = nodes.map((_, index) => index);
  const root = (index) => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  };
  const connect = (a, b) => { parents[root(a)] = root(b); };
  const idIndex = new Map(), identifierIndex = new Map(), assetIndex = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.kind === "existing") assetIndex.set(node.asset.id, i);
    const assetId = idKey(node.row.asset_code);
    if (assetId) {
      if (idIndex.has(assetId)) connect(i, idIndex.get(assetId));
      else idIndex.set(assetId, i);
    }
    for (const value of new Set(identifierFields.map((field) => identifierKey(node.row[field])).filter(Boolean))) {
      if (identifierIndex.has(value)) connect(i, identifierIndex.get(value));
      else identifierIndex.set(value, i);
    }
  }
  const previewByNumber = new Map(preview.map((item) => [item.row_number, item]));
  for (let i = 0; i < rows.length; i++) {
    for (const match of previewByNumber.get(rows[i].row_number)?.potential_matches || []) {
      if (assetIndex.has(match.id)) connect(i, assetIndex.get(match.id));
    }
  }
  const components = new Map();
  nodes.forEach((node, index) => {
    const group = root(index);
    if (!components.has(group)) components.set(group, []);
    components.get(group).push(node);
  });
  return [...components.values()].flatMap((members) => {
    const spreadsheet = members.filter((member) => member.kind === "spreadsheet");
    const existing = members.filter((member) => member.kind === "existing");
    if (!spreadsheet.length) return [];
    const hasWarning = spreadsheet.some(({ row }) => {
      const item = previewByNumber.get(row.row_number);
      return item?.duplicate || item?.potential_matches?.length ||
        item?.warnings?.some((warning) => /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning));
    });
    if (members.length < 2 && !hasWarning) return [];
    if (spreadsheet.length === 1 && existing.length === 1 && !hasWarning &&
      comparedFields.every((field) => String(spreadsheet[0].row[field] || "") === String(existing[0].row[field] || ""))) {
      return [];
    }
    const distinctAssetIds = new Set(spreadsheet.map(({ row }) => idKey(row.asset_code)).filter(Boolean));
    const noErrors = spreadsheet.every(({ row }) => !row.input_errors?.length && !!row.asset_code &&
      comparedFields.every((field) => Object.prototype.hasOwnProperty.call(rawRows.get(row.row_number) || {}, field)));
    const sameFields = (fields) => fields.every((field) =>
      new Set(spreadsheet.map(({ row }) => comparableValue(field, comparable(row, field, rawRows)))).size === 1 &&
      new Set(spreadsheet.map(({ row }) => comparableValue(field, row[field]))).size === 1);
    const identical = spreadsheet.length > 1 && distinctAssetIds.size === 1 && noErrors && sameFields(comparedFields);
    const divisionsOnly = spreadsheet.length > 1 && distinctAssetIds.size === 1 && noErrors &&
      sameFields(comparedFields.filter((field) => field !== "divisions")) && !sameFields(["divisions"]);
    return [{
      key: members.map((member) => member.key).sort().join("|"),
      members,
      spreadsheet,
      existing,
      identical,
      divisionsOnly,
      suppliersOnly: spreadsheet.length > 1 && distinctAssetIds.size === 1 && noErrors &&
        sameFields(comparedFields.filter((field) => field !== "supplier")) && !sameFields(["supplier"]),
      materialConflict: ["description", "plant_type"].some((field) =>
        new Set(members.map(({ row }) => comparableValue(field, row[field]))).size > 1),
      differentAssetIds: distinctAssetIds.size > 1,
      hasWarning: !!hasWarning,
    }];
  });
}

export function canAutomaticallyConsolidate(group, preview) {
  const first = group.spreadsheet[0];
  const checked = preview.find((item) => item.row_number === first.row.row_number);
  return group.identical && !group.existing.length && !!checked &&
    !checked.existing && !checked.duplicate && !checked.errors?.length &&
    !checked.potential_matches?.length && !checked.warnings?.some((warning) =>
      /^Potential duplicate (serial number|registration|machine identifier)/i.test(warning));
}

export function resolveDuplicateGroup(group, action, selectedNumbers, fieldValues = {}) {
  const selected = group.spreadsheet.filter(({ row }) => selectedNumbers.includes(row.row_number));
  if (new Set(selectedNumbers).size !== selectedNumbers.length || selected.length !== selectedNumbers.length) {
    throw new PlantImportValidationError("Select records from this group.");
  }
  if (!["keep", "combine", "distinct", "exclude"].includes(action)) {
    throw new PlantImportValidationError("Choose how to resolve this group.");
  }
  if (action === "exclude" && selected.length) throw new PlantImportValidationError("Exclude all records or choose another action.");
  if (["keep", "combine"].includes(action) && selected.length !== 1) {
    throw new PlantImportValidationError("Choose one record to keep.");
  }
  if (action === "combine" && (group.differentAssetIds || group.spreadsheet.some(({ row }) => !row.asset_code))) {
    throw new PlantImportValidationError("Only records with the same Asset ID can be combined.");
  }
  if (action === "distinct") {
    const identifiers = selected.map(({ row }) => idKey(row.asset_code));
    if (!selected.length || identifiers.some((id) => !id) || new Set(identifiers).size !== identifiers.length) {
      throw new PlantImportValidationError("Each selected record needs a different Asset ID.");
    }
  }
  const fields = ["description", "machine_identifier", "machine_reg", "serial_number", "supplier", "plant_type", "divisions"];
  if (Object.keys(fieldValues).some((field) => !fields.includes(field)) ||
    Object.values(fieldValues).some((value) => typeof value !== "string")) {
    throw new PlantImportValidationError("Enter valid machinery details.");
  }
  return {
    action,
    selected: selectedNumbers,
    fields: fieldValues,
    sourceRows: group.spreadsheet.map(({ row }) => row.row_number),
  };
}
