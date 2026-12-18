import React, { useState } from "react";
import { resolveDuplicateGroup } from "./plantDuplicateGroups";
import { plantImportErrorMessage } from "./plantImportErrors";

const fields = [
  ["asset_code", "Asset ID"], ["description", "Plant description"],
  ["machine_identifier", "Combined identifier"], ["machine_reg", "Registration"],
  ["serial_number", "Serial number"], ["supplier", "Supplier"],
  ["plant_type", "Plant type"], ["divisions", "Divisions"],
];

function GroupCard({ group, resolution, onApply, disabled, rawRows }) {
  const first = group.spreadsheet[0].row;
  const startingValues = (row) => {
    const existing = group.existing.find((member) =>
      member.row.asset_code.trim().toLowerCase() === row.asset_code.trim().toLowerCase());
    return Object.fromEntries(fields.slice(1).map(([field]) => [
      field, field === "divisions" ? row[field] || "" : (existing ? existing.row[field] : row[field]) || "",
    ]));
  };
  const identifierNames = ["machine_identifier", "machine_reg", "serial_number"];
  const primaryIdentifier = identifierNames.find((field) => group.members.some((member) => member.row[field])) || "machine_identifier";
  const visibleIdentifiers = identifierNames.filter((field) => field === primaryIdentifier || group.members.some((member) =>
    member.row[field] && member.row[field] !== member.row[primaryIdentifier]));
  const visibleFields = fields.filter(([field]) => !identifierNames.includes(field) || visibleIdentifiers.includes(field))
    .map(([field, label]) => [field, field === primaryIdentifier ? "Machine Reg / Serial Number" : label]);
  const displayValues = (field) => group.members.map((member) => String(member.kind === "spreadsheet"
    ? rawRows.get(member.row.row_number)?.[field] ?? member.row[field] ?? ""
    : member.row[field] || ""));
  const differences = visibleFields.filter(([field]) => new Set(displayValues(field)).size > 1).map(([, label]) => label);
  const [action, setAction] = useState(resolution?.action || (group.divisionsOnly ? "combine" : "keep"));
  const [chosen, setChosen] = useState(resolution?.selected || [first.row_number]);
  const [values, setValues] = useState(Object.fromEntries(fields.slice(1).map(([field]) => [
    field, field === "divisions" && group.divisionsOnly
      ? [...new Set(group.spreadsheet.flatMap(({ row }) => row.divisions.split(",").map((name) => name.trim()).filter(Boolean)))].join(", ")
      : resolution?.fields?.[field] ?? startingValues(first)[field],
  ])));
  const [error, setError] = useState("");
  const [validating, setValidating] = useState(false);
  function chooseOne(number) {
    const row = group.spreadsheet.find((member) => member.row.row_number === number).row;
    setChosen([number]);
    setValues(startingValues(row));
  }
  async function accept() {
    setValidating(true);
    try {
      const selected = action === "exclude" ? [] : chosen;
      const edit = ["keep", "combine"].includes(action) ? values : {};
      await onApply(resolveDuplicateGroup(group, action, selected, edit));
      setError("");
    } catch (problem) {
      setError(plantImportErrorMessage(problem, "check the duplicate decision"));
    } finally { setValidating(false); }
  }
  return <div className="plant-duplicate-card">
    <p>{group.identical ? "These spreadsheet records are identical." : group.divisionsOnly
      ? `The spreadsheet rows differ only in divisions. Combining divisions is recommended.${group.existing.length ? " Review existing machinery too." : ""}`
      : group.differentAssetIds ? "Different Asset IDs share an identifier. Do not combine them without checking."
        : "These records share an Asset ID or may refer to the same machinery."}</p>
    {differences.length > 0 && <p>Differences: {differences.join(", ")}.</p>}
    <div className="plant-import-table-wrap"><table className="plant-import-table">
      <thead><tr><th>Field</th>{group.members.map((member) => <th key={member.key}>
        {member.kind === "existing" ? `Existing: ${member.row.asset_code}` : `Excel row ${member.row.row_number}`}
      </th>)}</tr></thead>
      <tbody>{visibleFields.map(([field, label]) => {
        const valuesForField = displayValues(field);
        const different = new Set(valuesForField).size > 1;
        return <tr key={field}><th scope="row">{label}</th>{group.members.map((member, index) =>
          <td key={member.key} className={different ? "plant-duplicate-difference" : ""}>
            <span className="plant-duplicate-value">{valuesForField[index] || "—"}</span>
            {valuesForField[index] !== valuesForField[index].trim() && " (surrounding spaces)"}
          </td>)}</tr>;
      })}</tbody>
    </table></div>
    <label>Resolution <select value={action} disabled={disabled} onChange={(event) => {
      setAction(event.target.value);
      if (["keep", "combine"].includes(event.target.value) && chosen.length !== 1) {
        chooseOne(chosen[0] ?? first.row_number);
      }
      if (event.target.value === "combine") {
        setValues((current) => ({ ...current, divisions: [...new Set(group.spreadsheet.flatMap(({ row }) =>
          row.divisions.split(",").map((name) => name.trim()).filter(Boolean)))].join(", ") }));
      }
    }}>
      <option value="keep">Keep one record and exclude the others</option>
      <option value="combine" disabled={group.differentAssetIds}>Combine records and divisions</option>
      <option value="distinct">Keep selected records as distinct machinery</option>
      <option value="exclude">Exclude all records</option>
    </select></label>
    {action !== "exclude" && <fieldset disabled={disabled}><legend>{action === "distinct" ? "Select distinct records" : "Choose the record to keep"}</legend>
      {group.spreadsheet.map(({ row }) => <label key={row.row_number} className="plant-duplicate-choice">
        <input type={action === "distinct" ? "checkbox" : "radio"} name={`duplicate-${group.key}`}
          checked={chosen.includes(row.row_number)} onChange={(event) => {
            if (action !== "distinct") chooseOne(row.row_number);
            else setChosen((current) => event.target.checked ? [...current, row.row_number] : current.filter((number) => number !== row.row_number));
          }} /> Excel row {row.row_number}: {row.asset_code || "(missing Asset ID)"}
      </label>)}
    </fieldset>}
    {["keep", "combine"].includes(action) && <details><summary>Select or edit consolidated values</summary>
      {group.existing.length > 0 && <p>Existing machinery values are retained unless you change them here.</p>}
      <div className="plant-import-inline-fields">{fields.slice(1).map(([field, label]) => <label key={field}>{label}
        <input list={`duplicate-${field}`} value={values[field]} disabled={disabled} onChange={(event) =>
          setValues((current) => ({ ...current, [field]: event.target.value }))} />
        <datalist id={`duplicate-${field}`}>{[...new Set(group.members.map((member) => member.row[field]).filter(Boolean))]
          .map((value) => <option key={value} value={value} />)}</datalist>
      </label>)}</div>
    </details>}
    {error && <p className="plant-import-error" role="alert">{error}</p>}
    <button type="button" className="plant-btn plant-btn-primary" disabled={disabled || validating} onClick={accept}>Accept &amp; next</button>
  </div>;
}

export default function PlantDuplicateResolution({ groups, resolutions, onApply, onUndo, disabled, rawRows }) {
  const [position, setPosition] = useState(() => Math.max(0, groups.findIndex((group) => !resolutions[group.key])));
  const [viewAll, setViewAll] = useState(false);
  const index = Math.min(position, Math.max(0, groups.length - 1));
  const group = groups[index];
  const remaining = groups.filter((item) => !resolutions[item.key]).length;
  if (!groups.length) return null;
  const progress = Math.round((groups.length - remaining) * 100 / groups.length);
  return <section className="plant-issue-group" aria-label="Duplicate resolution">
    <div className="plant-import-section-heading"><div><h5>Duplicate resolution</h5>
      <p>{remaining} {remaining === 1 ? "group requires" : "groups require"} a decision · {groups.reduce((total, item) => total + item.spreadsheet.length, 0)} affected spreadsheet records</p></div>
      <button type="button" className="plant-btn plant-btn-secondary" onClick={() => setViewAll(!viewAll)}>{viewAll ? "Back to group" : "View all"}</button></div>
    <div className="plant-import-progress" role="progressbar" aria-label="Duplicate resolution progress"
      aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${progress}%` }} /></div>
    {viewAll ? <ul>{groups.map((item, itemIndex) => <li key={item.key}>
      Rows {item.spreadsheet.map(({ row }) => row.row_number).join(", ")} — {resolutions[item.key] ? "Resolved" : "Requires review"}{" "}
      <button type="button" className="plant-btn plant-btn-link" onClick={() => { setPosition(itemIndex); setViewAll(false); }}>Review</button>
    </li>)}</ul> : <>
      <p>Group {index + 1} of {groups.length} · {resolutions[group.key] ? "Resolved" : "Requires review"}</p>
      <GroupCard key={`${group.key}:${!!resolutions[group.key]}`} group={group} resolution={resolutions[group.key]} disabled={disabled} rawRows={rawRows}
        onApply={async (decision) => { await onApply(group, decision); setPosition(Math.min(index + 1, groups.length - 1)); }} />
      <div className="plant-import-card-footer"><div>
        <button type="button" className="plant-btn plant-btn-secondary" disabled={index === 0} onClick={() => setPosition(index - 1)}>Previous</button>
        <button type="button" className="plant-btn plant-btn-secondary" disabled={index + 1 >= groups.length} onClick={() => setPosition(index + 1)}>Skip for now</button>
        {resolutions[group.key] && <button type="button" className="plant-btn plant-btn-secondary" disabled={disabled}
          onClick={() => onUndo(group)}>Undo decision</button>}
      </div></div>
    </>}
  </section>;
}
