import React, { useEffect, useRef, useState } from "react";
import PlantBulkImport, { PlantAuditHistory } from "./PlantBulkImport";
import { assetIdSuggestions, primaryIdentifier } from "./plantIdentifiers";
import { distinctPlantIdentifiers, filterPlantAssets, getDivisionBadgeStyle, plantClassification } from "./plantManagementHelpers";
import "./PlantManagement.css";

const emptyDraft = { assetCode: "", description: "", serial: "", registration: "", identifier: "", supplier: "", plantType: "", divisionIds: [], other: false, otherName: "" };
const draftValues = (form) => Object.fromEntries(Object.keys(emptyDraft).map((key) => [key, form[key]]));
const assetDraft = (asset) => ({
  assetCode: asset.asset_code || "", description: asset.display_name || "", serial: asset.serial_number || "",
  registration: asset.machine_reg || "", identifier: asset.machine_identifier || "", supplier: asset.supplier || "",
  plantType: asset.plant_type || "", divisionIds: asset.division_ids || [], other: false, otherName: "",
});

function Dialog({ title, children, onClose, wide = false }) {
  const ref = useRef(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const previous = document.activeElement;
    const dialog = ref.current;
    dialog?.querySelector("button, input, select")?.focus();
    function keydown(event) {
      if (event.key === "Escape") { event.preventDefault(); closeRef.current(); }
      if (event.key !== "Tab") return;
      const controls = [...dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.getClientRects().length);
      if (!controls.length) { event.preventDefault(); return; }
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", keydown);
    return () => { document.removeEventListener("keydown", keydown); previous?.focus(); };
  }, []);
  return <div className="pm-overlay">
    <section ref={ref} className={`pm-dialog${wide ? " pm-dialog-wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby="pm-dialog-title">
      <header className="pm-dialog-header"><h2 id="pm-dialog-title">{title}</h2>
        <button type="button" className="pm-icon" aria-label={`Close ${title}`} onClick={onClose}>×</button></header>
      <div className="pm-dialog-body">{children}</div>
    </section>
  </div>;
}

function Regions({ names = [] }) {
  if (!names.length) return <span className="pm-muted">—</span>;
  const badge = (name) => <span className="pm-badge" key={name} style={getDivisionBadgeStyle(name)}>{name}</span>;
  return <div className="pm-badges">{names.slice(0, 2).map(badge)}
    {names.length > 2 && <details className="pm-more"><summary>+{names.length - 2} more</summary><div className="pm-badges">{names.slice(2).map(badge)}</div></details>}
  </div>;
}

function PlantForm({ form, asset, divisions, suppliers, plantTypes, busy, onSave, onClose, message }) {
  const primary = asset ? primaryIdentifier(asset).field : "machine_identifier";
  const primaryValue = primary === "machine_reg" ? form.registration : primary === "serial_number" ? form.serial : form.identifier;
  const setPrimary = primary === "machine_reg" ? form.setRegistration : primary === "serial_number" ? form.setSerial : form.setIdentifier;
  const suggestions = !asset && !form.assetCode ? assetIdSuggestions({ machine_identifier: form.identifier, machine_reg: form.registration, serial_number: form.serial }) : [];
  const selected = suggestions.find((item) => item.field === form.idSource) || suggestions[0];
  return <form className="pm-form" onSubmit={(event) => { event.preventDefault(); onSave(); }}>
    <div className="pm-form-grid">
      <label><span>Asset ID <span className="pm-required">*</span></span><input value={form.assetCode} onChange={(e) => form.setAssetCode(e.target.value)} required /></label>
      <label>Plant description<input value={form.description} onChange={(e) => form.setDescription(e.target.value)} /></label>
      <label>Machine Reg / Serial Number<input value={primaryValue} onChange={(e) => setPrimary(e.target.value)} />
        {asset && primary !== "machine_identifier" && <small>Saved as {primary === "machine_reg" ? "registration" : "serial number"}.</small>}</label>
      <label>Supplier<input list="pm-suppliers" value={form.supplier} onChange={(e) => form.setSupplier(e.target.value)} /></label>
      <label>Plant type<input list="pm-types" value={form.plantType} onChange={(e) => form.setPlantType(e.target.value)} /></label>
    </div>
    <datalist id="pm-suppliers">{suppliers.map((item) => <option key={item.name} value={item.name} />)}</datalist>
    <datalist id="pm-types">{plantTypes.map((item) => <option key={item.name} value={item.name} />)}</datalist>
    <details className="pm-disclosure"><summary>Additional identifiers</summary><div className="pm-form-grid">
      {primary !== "machine_identifier" && <label>Combined identifier<input value={form.identifier} onChange={(e) => form.setIdentifier(e.target.value)} /></label>}
      {primary !== "machine_reg" && <label>Machine registration<input value={form.registration} onChange={(e) => form.setRegistration(e.target.value)} /></label>}
      {primary !== "serial_number" && <label>Serial number<input value={form.serial} onChange={(e) => form.setSerial(e.target.value)} /></label>}
    </div></details>
    {selected && <div className="pm-id-suggestion"><label>Use an existing identifier as the Asset ID
      <select value={selected.field} onChange={(e) => form.setIdSource(e.target.value)}>{suggestions.map((item) => <option key={item.field} value={item.field}>{item.label}: {item.value}</option>)}</select></label>
      <button type="button" className="pm-button" disabled={busy} onClick={() => form.chooseId(selected.value)}>Check and use Asset ID</button></div>}
    <fieldset className="pm-regions"><legend>Assigned regions <span className="pm-required">*</span></legend>
      <div className="pm-region-grid">{divisions.map((division) => <label key={division.id}>
        <input type="checkbox" checked={form.divisionIds.includes(division.id)} onChange={() => form.toggleDivision(division.id)} /><span>{division.name}</span>
      </label>)}</div>
      <label className="pm-other"><input type="checkbox" checked={form.other} onChange={(e) => form.setOther(e.target.checked)} /> Add another region</label>
      {form.other && <label>New region name<input value={form.otherName} onChange={(e) => form.setOtherName(e.target.value)} /></label>}
    </fieldset>
    {message && <p className="pm-message" role="status">{message}</p>}
    <div className="pm-dialog-actions"><button type="button" className="pm-button" disabled={busy} onClick={onClose}>Cancel</button>
      <button type="submit" className="pm-button pm-primary" disabled={busy}>{busy ? "Saving…" : asset ? "Save Changes" : "Add Plant"}</button></div>
  </form>;
}

function AssetActions({ asset, loading, onEdit, onDetails, onHistory, onDelete }) {
  const choose = (event, action) => {
    event.currentTarget.closest("details").open = false;
    action();
  };
  return <div className="pm-row-actions"><button className="pm-button pm-small" type="button" disabled={loading} onClick={() => onEdit(asset)}>Edit</button>
    <details className="pm-actions"><summary aria-label={`More actions for ${asset.asset_code}`}>•••</summary><div>
      <button type="button" onClick={(event) => choose(event, () => onDetails(asset))}>View details</button>
      <button type="button" onClick={(event) => choose(event, () => onHistory(asset))}>View change history</button>
      <button type="button" className="pm-danger" disabled={loading} onClick={(event) => choose(event, () => onDelete(asset.id, asset.asset_code))}>Delete</button>
    </div></details></div>;
}

export default function PlantManagementView({ assets, divisions, suppliers, plantTypes, loading, dataLoaded, saving, message, withAuthRetry, currentUser,
  onImported, onAdd, onEdit, onSave, onCancelEdit, onResetAdd, onDelete, addForm, editForm }) {
  const [view, setView] = useState("register");
  const [visited, setVisited] = useState([]);
  const [mappingRevision, setMappingRevision] = useState(0);
  const [dialog, setDialog] = useState(null);
  const [search, setSearch] = useState("");
  const [region, setRegion] = useState("");
  const [supplier, setSupplier] = useState("");
  const [plantType, setPlantType] = useState("");
  const [ownership, setOwnership] = useState("");
  const [sort, setSort] = useState({ field: "asset_code", direction: 1 });
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const activeForm = dialog?.kind === "add" ? addForm : dialog?.kind === "edit" ? editForm : null;
  const dirty = activeForm && JSON.stringify(draftValues(activeForm)) !== dialog.initial;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const openView = (next) => { setVisited((old) => old.includes(next) ? old : [...old, next]); setView(next); };
  const updateFilter = (setter) => (event) => { setter(event.target.value); setPage(0); };
  const clear = () => { setSearch(""); setRegion(""); setSupplier(""); setPlantType(""); setOwnership(""); setPage(0); };
  const startAdd = () => { onResetAdd(); setDialog({ kind: "add", initial: JSON.stringify(emptyDraft) }); };
  const startEdit = (asset) => { onEdit(asset); setDialog({ kind: "edit", asset, initial: JSON.stringify(assetDraft(asset)) }); };
  const closeDialog = () => {
    if (!dialog || loading || saving) return;
    if (dirty && !window.confirm("Discard your unsaved changes?")) return;
    if (dialog.kind === "edit") onCancelEdit();
    setDialog(null);
  };
  const save = async () => {
    const result = dialog.kind === "add" ? await onAdd() : await onSave(dialog.asset);
    if (result) setDialog(null);
  };
  const filtered = filterPlantAssets(assets, { search, region, supplier, plantType, ownership });
  const valueFor = (asset, field) => field === "identifier" ? primaryIdentifier(asset).value : field === "regions" ? (asset.division_names || []).join(", ") : asset[field];
  const sorted = [...filtered].sort((a, b) => sort.direction * String(valueFor(a, sort.field) || "").localeCompare(String(valueFor(b, sort.field) || ""), undefined, { numeric: true, sensitivity: "base" }));
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const rows = sorted.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const columns = [["asset_code", "Asset ID"], ["display_name", "Plant description"], ["identifier", "Machine Reg / Serial Number"],
    ["supplier", "Supplier"], ["plant_type", "Plant type"], ["regions", "Regions"]];
  const actionProps = { loading, onEdit: startEdit, onDetails: (asset) => setDialog({ kind: "details", asset }),
    onHistory: (asset) => setDialog({ kind: "history", asset }), onDelete };
  return <main className="pm-page">
    <header className="pm-heading"><div><p className="pm-eyebrow">MACHINERY REGISTER</p><h1>Plant Management</h1>
      <p>Manage machinery and regional assignments.</p></div>
      <div className="pm-toolbar"><button type="button" className="pm-button pm-primary" onClick={startAdd}>+ Add Plant</button>
        <button type="button" className="pm-button" onClick={() => openView("import")}>Bulk Import</button>
        <button type="button" className="pm-button" onClick={() => openView("history")}>Import History</button>
        <button type="button" className="pm-button" onClick={() => openView("mappings")}>Manage Mappings</button></div></header>
    <section hidden={view !== "register"}>
      {message && !dialog && <p className="pm-message" role="status">{message}</p>}
      <div className="pm-stats">
        {[["Total machinery", assets.length, ""], ["Internal plant", assets.filter((item) => plantClassification(item.supplier) === "internal").length, "internal"],
          ["External plant", assets.filter((item) => plantClassification(item.supplier) === "external").length, "external"],
          ["Unclassified plant", assets.filter((item) => plantClassification(item.supplier) === "unclassified").length, "unclassified"]].map(([label, count, filter]) =>
          <button type="button" key={label} className={`pm-stat${ownership === filter ? " selected" : ""}`} onClick={() => { setOwnership(filter); setPage(0); }}>
            <span>{label}</span><strong>{dataLoaded ? count : "—"}</strong><small>{filter ? "Filter machinery" : "All visible machinery"}</small></button>)}
        <button type="button" className="pm-stat" onClick={() => document.getElementById("pm-region-filter")?.focus()}><span>Regions</span><strong>{dataLoaded ? divisions.length : "—"}</strong><small>Choose a region</small></button>
      </div>
      <div className="pm-panel"><div className="pm-panel-title"><div><h2>Machinery register</h2><p>{filtered.length} matching {filtered.length === 1 ? "record" : "records"}</p></div></div>
        <div className="pm-filters">
          <label className="pm-search">Search machinery<input type="search" placeholder="Search ID, description, identifier or supplier" value={search} onChange={updateFilter(setSearch)} /></label>
          <label>Region<select id="pm-region-filter" value={region} onChange={updateFilter(setRegion)}><option value="">All regions</option>{divisions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>Supplier<select value={supplier} onChange={updateFilter(setSupplier)}><option value="">All suppliers</option>{suppliers.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}</select></label>
          <label>Plant type<select value={plantType} onChange={updateFilter(setPlantType)}><option value="">All plant types</option>{plantTypes.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}</select></label>
          <label>Internal / External<select value={ownership} onChange={updateFilter(setOwnership)}><option value="">All machinery</option><option value="internal">Internal</option><option value="external">External</option><option value="unclassified">Unclassified</option></select></label>
          <button type="button" className="pm-button" onClick={clear}>Clear filters</button>
        </div>
        <div className="pm-table-wrap"><table className="pm-table"><thead><tr>{columns.map(([field, label]) => <th key={field}
          aria-sort={sort.field === field ? (sort.direction === 1 ? "ascending" : "descending") : "none"}>
          <button type="button" onClick={() => { setSort({ field, direction: sort.field === field ? -sort.direction : 1 }); setPage(0); }}>{label}{sort.field === field ? (sort.direction === 1 ? " ↑" : " ↓") : ""}</button></th>)}<th>Actions</th></tr></thead>
          <tbody>{rows.map((asset) => <tr key={asset.id}><td className="pm-asset-id">{asset.asset_code}</td><td>{asset.display_name || "—"}</td>
            <td>{primaryIdentifier(asset).value || "—"}</td><td>{asset.supplier || "—"}</td><td>{asset.plant_type || "—"}</td>
            <td><Regions names={asset.division_names} /></td><td><AssetActions asset={asset} {...actionProps} /></td></tr>)}</tbody></table></div>
        <div className="pm-cards">{rows.map((asset) => <article className="pm-machine-card" key={asset.id}><div><strong>{asset.asset_code}</strong><h3>{asset.display_name || "Unnamed machinery"}</h3></div>
          <dl><dt>Machine Reg / Serial Number</dt><dd>{primaryIdentifier(asset).value || "—"}</dd><dt>Supplier</dt><dd>{asset.supplier || "—"}</dd>
            <dt>Plant type</dt><dd>{asset.plant_type || "—"}</dd><dt>Regions</dt><dd><Regions names={asset.division_names} /></dd></dl>
          <AssetActions asset={asset} {...actionProps} /></article>)}</div>
        {!loading && rows.length === 0 && <p className="pm-empty">No machinery matches these filters.</p>}
        <div className="pm-pagination"><label>Rows per page<select value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }}>
          {[10, 25, 50, 100].map((size) => <option key={size}>{size}</option>)}</select></label>
          <span>Page {currentPage + 1} of {pages}</span><button type="button" className="pm-button pm-small" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button>
          <button type="button" className="pm-button pm-small" disabled={currentPage >= pages - 1} onClick={() => setPage(currentPage + 1)}>Next</button></div>
      </div>
    </section>
    {["import", "history", "mappings"].map((item) => visited.includes(item) && <section key={item} hidden={view !== item} className="pm-focused">
      <button type="button" className="pm-back" onClick={() => setView("register")}>← Back to machinery register</button>
      <PlantBulkImport mode={item} onImported={onImported} withAuthRetry={withAuthRetry} divisions={divisions} suppliers={suppliers} plantTypes={plantTypes} assets={assets} currentUser={currentUser}
        mappingRevision={mappingRevision} onMappingsChanged={() => setMappingRevision((value) => value + 1)} />
    </section>)}
    {dialog && <Dialog title={dialog.kind === "add" ? "Add Plant" : dialog.kind === "edit" ? "Edit Plant" : dialog.kind === "details" ? "Machinery details" : "Change history"} onClose={closeDialog} wide={dialog.kind === "history"}>
      {["add", "edit"].includes(dialog.kind) ? <PlantForm form={dialog.kind === "add" ? addForm : editForm} asset={dialog.asset}
        divisions={divisions} suppliers={suppliers} plantTypes={plantTypes} busy={loading || saving} onSave={save} onClose={closeDialog} message={message} />
        : dialog.kind === "details" ? <div className="pm-details"><h3>{dialog.asset.asset_code} · {dialog.asset.display_name || "Unnamed machinery"}</h3>
          <dl>{[...distinctPlantIdentifiers(dialog.asset).map(({ label, value }) => [label, value]),
            ["Supplier", dialog.asset.supplier],
            ["Plant type", dialog.asset.plant_type]].map(([label, value]) => <React.Fragment key={label}><dt>{label}</dt><dd>{value || "—"}</dd></React.Fragment>)}
            <dt>Regions</dt><dd><Regions names={dialog.asset.division_names} /></dd></dl></div>
          : <PlantAuditHistory assetId={dialog.asset.id} withAuthRetry={withAuthRetry} divisions={divisions} currentUser={currentUser} />}
    </Dialog>}
  </main>;
}
