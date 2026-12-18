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
