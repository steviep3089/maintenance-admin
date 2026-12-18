export function primaryIdentifier(row) {
  for (const field of ["machine_identifier", "machine_reg", "serial_number"]) {
    if (row[field]) return { field, value: row[field] };
  }
  return { field: "machine_identifier", value: "" };
}

export function assetIdSuggestions(row) {
  return [
    ["machine_reg", "Use machine registration"],
    ["serial_number", "Use serial number"],
    ["machine_identifier", "Use combined identifier"],
  ].flatMap(([field, label]) => {
    const value = String(row[field] || "").trim();
    if (!value || /^n\s*\/\s*a$/i.test(value) || row.input_errors?.some((error) => error.field === field)) return [];
    return [{ field, label, value }];
  });
}

export function hasDistinctIdentifiers(row) {
  return new Set(["machine_identifier", "machine_reg", "serial_number"]
    .map((field) => String(row[field] || "").trim().toLowerCase()).filter(Boolean)).size > 1;
}

export function uniqueExistingIdentifierMatch(row, assets) {
  const normalize = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, "");
  const fields = ["machine_identifier", "machine_reg", "serial_number"];
  const identifiers = fields.filter((field) => !row.input_errors?.some((error) => error.field === field))
    .map((field) => normalize(row[field])).filter((value) => value && value !== "n/a");
  if (!identifiers.length) return null;
  const matches = assets.filter((asset) => asset.is_active && fields.some((field) =>
    identifiers.includes(normalize(asset[field]))));
  if (matches.length !== 1) return null;
  const asset = matches[0];
  const text = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  if ([["description", "display_name"], ["supplier", "supplier"], ["plant_type", "plant_type"]].some(([input, existing]) =>
    row[input] && asset[existing] && text(row[input]) !== text(asset[existing]))) return null;
  return asset;
}
