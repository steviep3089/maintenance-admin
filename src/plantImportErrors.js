export class PlantImportValidationError extends Error {}

export function plantImportErrorMessage(error, action) {
  if (error instanceof PlantImportValidationError) return error.message;
  return `We couldn't ${action}. Please try again. If the problem continues, contact your system administrator.`;
}

export function confirmationErrorMessage(error, reference, submitted) {
  if (error instanceof PlantImportValidationError) {
    return `${error.message}${submitted && reference ? ` Import reference: ${reference}.` : ""}`;
  }
  if (!submitted) {
    return "The import could not be started. Please try again. If the problem continues, contact your system administrator.";
  }
  const stale = new Set([
    "Import changed or contains invalid rows; preview it again",
    "Asset already exists; preview it again",
    "Existing asset changed or is unavailable; preview it again",
    "Selected existing name is missing or ambiguous; refresh reconciliation",
    "Proposed name now matches an existing entry; refresh and link or rename it",
    "Possible name conflicts changed; refresh reconciliation before creating",
  ]).has(error?.message);
  const advice = stale
    ? "Some machinery or names may have changed. Check import history before abandoning the retry and preparing a fresh preview."
    : "The import may or may not have completed. Check import history before retrying the same request or abandoning it. If the problem continues, contact your system administrator.";
  return `${advice} Import reference: ${reference}.`;
}
