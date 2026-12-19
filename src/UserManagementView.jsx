import React, { useEffect, useRef, useState } from "react";
import { getDivisionBadgeStyle } from "./plantManagementHelpers";
import { driveFolderId, normalizeRecipientEmail } from "./regionalRoutingHelpers";
import "./PlantManagement.css";
import "./UserManagement.css";

function Dialog({ title, onClose, children }) {
  const ref = useRef(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    const previous = document.activeElement;
    const node = ref.current;
    node?.querySelector("input, select, button")?.focus();
    function onKey(event) {
      if (event.key === "Escape") { event.preventDefault(); closeRef.current(); }
      if (event.key !== "Tab") return;
      const controls = [...node.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.getClientRects().length);
      if (!controls.length) { event.preventDefault(); return; }
      const first = controls[0], last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); previous?.focus(); };
  }, []);
  return <div className="pm-overlay"><section ref={ref} className="pm-dialog" role="dialog" aria-modal="true" aria-labelledby="um-dialog-title">
    <header className="pm-dialog-header"><h2 id="um-dialog-title">{title}</h2><button className="pm-icon" type="button" onClick={onClose} aria-label={`Close ${title}`}>×</button></header>
    <div className="pm-dialog-body">{children}</div>
  </section></div>;
}

function Badges({ names }) {
  return names?.length ? <div className="pm-badges">{names.map((name) =>
    <span key={name} className="pm-badge" style={getDivisionBadgeStyle(name)}>{name}</span>)}</div> : <span className="um-muted">None assigned</span>;
}

function Status({ label, good }) {
  return <span className={`um-status ${good ? "um-status-good" : "um-status-warn"}`}>{label}</span>;
}

function RegionChecks({ regions, value, setValue, allRegions, setAllRegions }) {
  function toggle(name) {
    setAllRegions(false);
    setValue(value.includes(name) ? value.filter((item) => item !== name) : [...value, name]);
  }
  return <fieldset className="pm-regions"><legend>Assigned regions</legend>
    <label className="um-all"><input type="checkbox" checked={allRegions} onChange={(event) => { setAllRegions(event.target.checked); if (event.target.checked) setValue([...regions]); }} /> All regions, including future regions</label>
    <p className="um-help">Regional access does not subscribe this user to notifications.</p>
    <div className="pm-region-grid">{regions.map((name) => <label key={name}><input type="checkbox" checked={value.includes(name)} onChange={() => toggle(name)} /><span>{name}</span></label>)}</div>
  </fieldset>;
}

function UserDialog({ user, regions, busy, regionsUnavailable, serverMessage, onClose, onSave }) {
  const [email, setEmail] = useState(user?.email || "");
  const [role, setRole] = useState(user?.role || "user");
  const [selected, setSelected] = useState(Array.isArray(user?.divisions) ? user.divisions : []);
  const [allRegions, setAllRegions] = useState(user?.all_regions === true);
  const [other, setOther] = useState("");
  const [error, setError] = useState("");
  async function submit(event) {
    event.preventDefault();
    if (!allRegions && !selected.length && !other.trim()) { setError("Select at least one region."); return; }
    setError("");
    const ok = await onSave({ email: email.trim(), role, divisions: selected, other: other.trim(), allRegions });
    if (ok) onClose(true);
  }
  return <form className="pm-form" onSubmit={submit}>
    <div className="pm-form-grid">
      <label>Email address<input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} disabled={!!user} /></label>
      <label>Role<select value={role} onChange={(event) => setRole(event.target.value)} disabled={!!user}>
        <option value="user">User</option><option value="admin">Administrator</option>
        {role === "manager" && <option value="manager">Manager</option>}
      </select></label>
    </div>
    {user && <p className="um-help">Email and role are managed separately. Edit regional access below.</p>}
    <RegionChecks regions={regions} value={selected} setValue={setSelected} allRegions={allRegions} setAllRegions={setAllRegions} />
    <label>Other region (optional)<input value={other} onChange={(event) => setOther(event.target.value)} placeholder="Enter a new region name" /></label>
    <p className="um-help">Entering a new name creates a region when the user is saved.</p>
    {regionsUnavailable && <p className="um-error" role="alert">Regions could not be refreshed. Close this window and refresh before changing access.</p>}
    {error && <p className="um-error" role="alert">{error}</p>}
    {serverMessage && <p className="um-error" role="alert">{serverMessage}</p>}
    <div className="pm-dialog-actions"><button type="button" className="pm-button" onClick={() => onClose()} disabled={busy}>Cancel</button>
      <button className="pm-button pm-primary" disabled={busy || regionsUnavailable}>{busy ? "Saving…" : user ? "Save Changes" : "Add User"}</button></div>
  </form>;
}

function RecipientDialog({ region, initial, users, preview, available, onClose, onSave, onTest }) {
  const [items, setItems] = useState(initial);
  const [search, setSearch] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState("");
  function add(value, name = "", userId = null) {
    const normalized = normalizeRecipientEmail(value);
    if (!normalized) { setError("Enter a valid email address."); return; }
    if (items.some((item) => normalizeRecipientEmail(item.email) === normalized)) { setError("This recipient is already listed."); return; }
    setItems([...items, { name, email: normalized, userId }]); setEmail(""); setError("");
  }
  async function save() {
    const removingFinal = initial.length > 0 && !items.length;
    if (removingFinal && !window.confirm(`Remove the final recipient for ${region}? New defects, including dangerous defects, will not generate an email.`)) return;
    setSaving(true);
    try {
      const saved = await onSave(items, removingFinal, initial.map((item) => item.recordId));
      if (!saved) setError("Could not confirm the changes were saved. Refresh and check before trying again.");
    } finally { setSaving(false); }
  }
  async function test() {
    if (!window.confirm(`Send a test email to the saved recipients for ${region}? Unsaved edits are not included.`)) return;
    setSaving(true);
    setTestResult("");
    try {
      const result = await onTest(region);
      if (!result) setTestResult("Test outcome could not be confirmed. Check Gmail before sending again.");
      else if (result.uncertain.length) setTestResult(`${result.sent} sent. Delivery uncertain for: ${result.uncertain.join(", ")}. Check Gmail before sending again.`);
      else setTestResult(`Test email sent to ${result.sent} ${result.sent === 1 ? "recipient" : "recipients"}.`);
    } finally { setSaving(false); }
  }
  return <div className="pm-form">
    <p className="um-help">Recipients are separate from account access and can cover multiple regions.</p>
    {!available && <p className="um-warning">Regional recipient configuration is unavailable. Changes cannot be saved.</p>}
    <label>Find an existing user<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name or email" /></label>
    {search.trim() && <div className="um-suggestions">{users.filter((user) => `${user.name || ""} ${user.email || ""}`.toLowerCase().includes(search.toLowerCase())).slice(0, 6).map((user) =>
      <button key={user.id} type="button" onClick={() => { add(user.email, user.name || user.display_name || "", user.id); setSearch(""); }}>{user.name || user.display_name || user.email} <small>{user.name || user.display_name ? user.email : ""}</small></button>)}</div>}
    <div className="um-inline"><label>Additional email address<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="shared@example.com" /></label>
      <button type="button" className="pm-button" onClick={() => add(email)}>Add email</button></div>
    <div className="um-list"><h3>Recipients ({items.length})</h3>{items.length ? items.map((item, index) => <div className="um-list-row" key={item.userId || item.email}><span><strong>{item.name || item.email}</strong>{item.name && <small>{item.email || item.userId}</small>}</span>
      <button type="button" className="um-remove" onClick={() => setItems(items.filter((_, i) => i !== index))}>Remove</button></div>) : <p className="um-help">No recipients configured.</p>}</div>
    {error && <p className="um-error" role="alert">{error}</p>}
    {testResult && <p className="um-help" role="status">{testResult}</p>}
    <button type="button" className="pm-button" disabled={preview || !available || !initial.length || saving || !onTest} onClick={test}>Send test email to saved recipients</button>
    <div className="pm-dialog-actions"><button type="button" className="pm-button" onClick={onClose} disabled={saving}>Cancel</button><button type="button" className="pm-button pm-primary" disabled={!available || saving} onClick={save}>{saving ? "Saving…" : preview ? "Save preview" : "Save changes"}</button></div>
  </div>;
}

function NotificationReview({ row, onReview }) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function review(action) {
    if (note.trim().length < 3) { setError("Describe how you verified the delivery first."); return; }
    const warning = action === "retry"
      ? "Confirm you checked Gmail and verified this message was not sent. Retrying may produce a duplicate if that check is wrong."
      : "Confirm you checked Gmail and verified this message was sent.";
    if (!window.confirm(warning)) return;
    setBusy(true);
    try {
      if (!(await onReview(row, action, note.trim()))) setError("Could not confirm the review. Refresh and check before trying again.");
    } finally { setBusy(false); }
  }
  return <div className="um-list-row"><div><strong>{row.email}</strong><small>Defect: {row.event?.defect_id || "Unavailable"} · {row.state === "unknown" ? "Delivery uncertain" : "Sending outcome unconfirmed"}</small>
    <label>Verification note<input value={note} onChange={(event) => setNote(event.target.value)} placeholder="How was delivery checked?" /></label>{error && <p className="um-error" role="alert">{error}</p>}</div>
    <div className="pm-row-actions"><button type="button" className="pm-button pm-small" disabled={busy} onClick={() => review("mark_sent")}>Mark sent</button>
      <button type="button" className="pm-button pm-small" disabled={busy} onClick={() => review("retry")}>Retry after verification</button></div></div>;
}

function DriveDialog({ initial, initialFallback, preview, available, onClose, onSave, onValidate }) {
  const [items, setItems] = useState(initial.map((item) => ({ ...item })));
  const [fallback, setFallback] = useState(initialFallback);
  const [error, setError] = useState("");
  const [validations, setValidations] = useState({});
  const [busy, setBusy] = useState(false);
  function update(index, field, value) {
    setValidations((current) => ({ ...current, [items[index].key]: null }));
    setItems(items.map((item, i) => i === index ? { ...item, [field]: value } : item));
  }
  async function save() {
    const seen = new Set();
    for (const item of items) {
      const id = item.global ? "__existing_global__" : driveFolderId(item.folder);
      if (!item.name.trim() || !id) { setError("Enter a name and a valid Google Drive folder URL or ID for each destination."); return; }
      if (seen.has(id)) { setError("A folder can only be listed once."); return; }
      seen.add(id);
    }
    setBusy(true);
    try {
      if (!(await onSave(items, fallback, initial.map((item) => item.recordId), initialFallback))) {
        setError("Could not confirm changes were saved. Refresh and check before trying again.");
      }
    } finally { setBusy(false); }
  }
  async function validate(item) {
    setBusy(true);
    try {
      const id = await onValidate(item);
      setValidations((current) => ({ ...current, [item.key]: id || false }));
    } finally { setBusy(false); }
  }
  function open(item) {
    const id = item.global ? validations[item.key] : driveFolderId(item.folder);
    if (!id) { setError("Validate the folder before opening it."); return; }
    window.open(`https://drive.google.com/drive/folders/${id}`, "_blank", "noopener,noreferrer");
  }
  return <div className="pm-form">
    <p className="um-help">Destinations are selected using the defect’s recorded region.</p>
    {!available && <p className="um-warning">Drive configuration is unavailable. Changes cannot be saved.</p>}
    {items.map((item, index) => <div className="um-destination" key={item.key}>
      <div className="um-destination-title"><strong>Destination {index + 1}</strong><button className="um-remove" type="button" onClick={() => setItems(items.filter((_, i) => i !== index))}>Remove</button></div>
      <div className="pm-form-grid"><label>Destination name<input value={item.name} onChange={(event) => update(index, "name", event.target.value)} /></label>
        <label>Google Drive folder URL or ID<input value={item.global ? "Existing global Drive folder" : item.folder} disabled={item.global} onChange={(event) => update(index, "folder", event.target.value)} /></label></div>
      <div className="pm-row-actions"><button type="button" className="pm-button pm-small" disabled={preview || !available || busy || !onValidate} onClick={() => validate(item)}>Validate folder</button>
        <button type="button" className="pm-button pm-small" disabled={preview || !available || busy} onClick={() => open(item)}>Open folder</button>
        {validations[item.key] === false && <span className="um-error">Folder could not be validated.</span>}
        {validations[item.key] && <span>Folder is writable.</span>}</div>
    </div>)}
    <button type="button" className="pm-button um-add" onClick={() => setItems([...items, { key: `new-${Date.now()}-${items.length}`, name: "", folder: "" }])}>+ Add destination</button>
    <button type="button" className="pm-button um-add" disabled={items.some((item) => item.global)} onClick={() => setItems([...items, { key: `global-${Date.now()}`, name: "Existing Drive folder", folder: "", global: true }])}>+ Add existing global folder</button>
    <label className="um-all"><input type="checkbox" checked={fallback} onChange={(event) => setFallback(event.target.checked)} /> Use the existing global folder only when no regional destinations are configured</label>
    {error && <p className="um-error" role="alert">{error}</p>}
    <div className="pm-dialog-actions"><button type="button" className="pm-button" onClick={onClose} disabled={busy}>Cancel</button><button type="button" className="pm-button pm-primary" disabled={!available || busy} onClick={save}>{busy ? "Working…" : preview ? "Save preview" : available ? "Save changes" : "Save unavailable"}</button></div>
  </div>;
}

export default function UserManagementView({ users = [], regions = [], loading = false, lastSync = "", usersError = "", message = "", busy = false, actionsBusy = false, regionsUnavailable = false,
  onRefresh, onCreate, onEdit, onDelete, onResend, onInviteContracts, onOpenUserDialog, preview = false, previewRouting = {},
  recipientsByRegion = {}, recipientLoadError = "", notificationReviews = [], onSaveRecipients, onReviewNotification, onTestRecipients,
  driveByRegion = {}, driveLoadError = "", onSaveDrive, onValidateDrive }) {
  const [tab, setTab] = useState("Users");
  const [search, setSearch] = useState("");
  const [region, setRegion] = useState("");
  const [role, setRole] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [dialog, setDialog] = useState(null);
  const [routing, setRouting] = useState(previewRouting);
  const [notice, setNotice] = useState("");
  const query = search.trim().toLowerCase();
  const filtered = users.filter((user) => (!region || user.divisions?.includes(region)) && (!role || user.role === role) &&
    (!status || user.status === status) && `${user.name || ""} ${user.display_name || ""} ${user.email || ""}`.toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const visible = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const recipients = preview ? Object.fromEntries(regions.map((name) => [name, routing[name]?.recipients || []])) : recipientsByRegion;
  const recipientAvailable = preview || (!!onSaveRecipients && !recipientLoadError);
  const missingRecipients = regions.filter((name) => !(recipients[name] || []).length);
  const drives = preview ? routing : driveByRegion;
  const driveAvailable = preview || (!!onSaveDrive && !driveLoadError);
  const missingDrive = regions.filter((name) => !(drives[name]?.destinations || []).length && !drives[name]?.fallback);
  function close(force = false) {
    if (busy) return;
    if (!force && dialog && !window.confirm("Close this window and discard unsaved changes?")) return;
    setDialog(null);
  }
  async function saveRoute(field, value, confirmEmpty = false, expectedIds = []) {
    if (preview) {
      setRouting({ ...routing, [dialog.region]: { ...routing[dialog.region], [field]: value } });
      setNotice("Preview updated locally only. No routing changes were saved.");
      close(true);
      return true;
    }
    if (field !== "recipients" || !onSaveRecipients) return false;
    const saved = await onSaveRecipients(dialog.region, value, confirmEmpty, expectedIds);
    if (saved) { setNotice("Regional recipients saved."); close(true); }
    return saved;
  }
  async function saveDrive(value, fallback, expectedIds, expectedFallback) {
    if (preview) {
      setRouting({ ...routing, [dialog.region]: { ...routing[dialog.region], destinations: value, fallback } });
      setNotice("Preview updated locally only. No routing changes were saved.");
      close(true);
      return true;
    }
    if (!onSaveDrive) return false;
    const saved = await onSaveDrive(dialog.region, value, fallback, expectedIds, expectedFallback);
    if (saved) { setNotice("Regional Drive configuration saved."); close(true); }
    return saved;
  }
  const changeFilter = (setter) => (event) => { setter(event.target.value); setPage(0); };
  function openUserDialog(value) { onOpenUserDialog?.(); setDialog(value); }
  function userActions(user) {
    return <div className="pm-row-actions"><button className="pm-button pm-small" type="button" onClick={() => openUserDialog({ kind: "edit", user })}>Edit</button>
      <details className="pm-actions"><summary aria-label={`More actions for ${user.email}`}>•••</summary><div>
        {["pending_setup", "invite_expired"].includes(user.status) && <button type="button" disabled={actionsBusy} onClick={() => onResend(user)}>Resend invite</button>}
        {!user.contracts_linked && user.contracts_lookup_configured !== false && <button type="button" disabled={actionsBusy} onClick={() => onInviteContracts(user)}>Invite to Contracts</button>}
        {!["admin", "manager"].includes(user.role) && <button type="button" disabled={actionsBusy} className="pm-danger" onClick={() => onDelete(user)}>Delete user</button>}
      </div></details></div>;
  }
  const displayStatus = (user) => ({ live: "Active", inactive: "Inactive", pending_setup: "Pending setup", invite_expired: "Invite expired" }[user.status] || "Unknown");
  const contractsStatus = (user) => user.contracts_lookup_configured === false ? "Contracts unavailable" : user.contracts_pending_setup ? "Contracts pending" : user.contracts_linked ? "Contracts linked" : "Not linked to Contracts";
  const cards = [
    { label: "Total users", count: users.length, selected: !role && !status, action: () => { setRole(""); setStatus(""); }, hint: "All roles and statuses" },
    { label: "Administrators", count: users.filter((item) => item.role === "admin").length, selected: role === "admin", action: () => setRole(role === "admin" ? "" : "admin"), hint: "Filter by role" },
    { label: "Active users", count: users.filter((item) => item.status === "live").length, selected: status === "live", action: () => setStatus(status === "live" ? "" : "live"), hint: "Filter by status" },
    { label: "Regions", count: regions.length, action: () => document.getElementById("um-region-filter")?.focus(), hint: "Choose a region" },
  ];
  return <main className="pm-page um-page">
    <header className="pm-heading"><div><p className="pm-eyebrow">PEOPLE &amp; REGIONAL ROUTING</p><h1>User Management</h1><p>Manage users and regional configurations.</p></div>
      {tab === "Users" && <div className="pm-toolbar"><button type="button" className="pm-button" onClick={onRefresh}>Refresh</button><button type="button" className="pm-button pm-primary" onClick={() => openUserDialog({ kind: "add" })}>+ Add User</button></div>}</header>
    <nav className="um-tabs" aria-label="User management sections">{["Users", "Responsible Persons", "Drive Folders"].map((item) => <button type="button" key={item} aria-current={tab === item ? "page" : undefined} className={tab === item ? "active" : ""} onClick={() => { setTab(item); setNotice(""); }}>{item}</button>)}</nav>
    {preview && <p className="um-preview" role="status">Synthetic preview — changes are local and do not affect real accounts or routing.</p>}
    {message && <p className="pm-message" role="status">{message}</p>}{notice && <p className="pm-message" role="status">{notice}</p>}
    {tab === "Users" ? <>
      <div className="pm-stats um-stats">
        {cards.map(({ label, count, selected, action, hint }) => <button type="button" className={`pm-stat${selected ? " selected" : ""}`} key={label} aria-pressed={selected === undefined ? undefined : selected} onClick={() => { action(); setPage(0); }}><span>{label}</span><strong>{(loading && !users.length && label !== "Regions") || (regionsUnavailable && label === "Regions") ? "—" : count}</strong><small>{usersError ? "Refresh to confirm" : hint}</small></button>)}
      </div>
      <section className="pm-panel"><div className="pm-panel-title"><h2>Users register</h2><p>{filtered.length} matching {filtered.length === 1 ? "user" : "users"}{lastSync ? ` · Last synced: ${lastSync}` : ""}</p></div>
        {usersError && <p className="um-warning" role="alert">{usersError}</p>}
        <div className="pm-filters"><label className="pm-search">Search users<input type="search" placeholder="Search name or email" value={search} onChange={changeFilter(setSearch)} /></label>
          <label>Region<select id="um-region-filter" value={region} onChange={changeFilter(setRegion)}><option value="">All regions</option>{regions.map((name) => <option key={name}>{name}</option>)}</select></label>
          <label>Role<select value={role} onChange={changeFilter(setRole)}><option value="">All roles</option><option value="admin">Administrator</option><option value="manager">Manager</option><option value="user">User</option></select></label>
          <label>Status<select value={status} onChange={changeFilter(setStatus)}><option value="">All statuses</option><option value="live">Active</option><option value="inactive">Inactive</option><option value="pending_setup">Pending setup</option><option value="invite_expired">Invite expired</option></select></label>
          <button type="button" className="pm-button" onClick={() => { setSearch(""); setRegion(""); setRole(""); setStatus(""); setPage(0); }}>Clear filters</button></div>
        <div className="pm-table-wrap"><table className="pm-table um-table"><thead><tr><th>Name</th><th>Email address</th><th>Role</th><th>Assigned regions</th><th>Account status</th><th>Actions</th></tr></thead>
          <tbody>{visible.map((user) => <tr key={user.id}><td>{user.name || user.display_name || "—"}</td><td>{user.email}<small className="um-account-detail">{contractsStatus(user)}</small></td><td>{user.role === "admin" ? "Administrator" : user.role === "manager" ? "Manager" : "User"}</td><td><Badges names={user.divisions} /></td><td><Status label={displayStatus(user)} good={user.status === "live"} /></td><td>{userActions(user)}</td></tr>)}</tbody></table></div>
        <div className="pm-cards">{visible.map((user) => <article className="pm-machine-card" key={user.id}><div className="um-card-head"><strong>{user.name || user.display_name || user.email}</strong><Status label={displayStatus(user)} good={user.status === "live"} /></div><p>{user.email}</p><p>{user.role === "admin" ? "Administrator" : user.role === "manager" ? "Manager" : "User"} · {contractsStatus(user)}</p><Badges names={user.divisions} /><div className="um-card-actions">{userActions(user)}</div></article>)}</div>
        {!loading && !visible.length && <p className="pm-empty">No users match these filters.</p>}
        <div className="pm-pagination"><label>Rows per page<select value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(0); }}>{[10, 25, 50, 100].map((n) => <option key={n}>{n}</option>)}</select></label><span>Page {currentPage + 1} of {pages}</span>
          <button type="button" className="pm-button pm-small" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button><button type="button" className="pm-button pm-small" disabled={currentPage >= pages - 1} onClick={() => setPage(currentPage + 1)}>Next</button></div>
      </section>
    </> : <>
      {!preview ? <div className="um-warning">{recipientAvailable ? `${missingRecipients.length} ${missingRecipients.length === 1 ? "region has" : "regions have"} no notification recipients. ` : "Regional recipient configuration is unavailable. "}{driveAvailable ? `${missingDrive.length} ${missingDrive.length === 1 ? "region has" : "regions have"} no Drive destination or fallback.` : "Drive configuration is unavailable."}</div> :
        <div className="um-warning"><strong>Configuration attention</strong><span>{missingRecipients.length} {missingRecipients.length === 1 ? "region has" : "regions have"} no recipients; {missingDrive.length} {missingDrive.length === 1 ? "region has" : "regions have"} no Drive destinations.</span>
          <div><button type="button" onClick={() => setTab("Responsible Persons")}>View recipients</button><button type="button" onClick={() => setTab("Drive Folders")}>View Drive folders</button></div></div>}
      <section className="pm-panel"><div className="pm-panel-title"><h2>{tab}</h2><p>{tab === "Responsible Persons" ? "Manage who receives new defect notifications for each region." : "Manage report destinations for each region."}</p></div>
        {tab === "Responsible Persons" && !preview && recipientLoadError && <p className="um-warning" role="alert">{recipientLoadError}</p>}
        {tab === "Drive Folders" && !preview && driveLoadError && <p className="um-warning" role="alert">{driveLoadError}</p>}
        {tab === "Responsible Persons" && !preview && notificationReviews.length > 0 && <div className="um-route-list"><h3>Notification deliveries requiring review</h3><p className="um-help">Check Gmail before marking a message sent or authorising a retry.</p>{notificationReviews.map((row) => <NotificationReview key={`${row.request_id}:${row.email}`} row={row} onReview={onReviewNotification} />)}</div>}
        <div className="um-route-list">{regions.map((name) => {
          const isRecipients = tab === "Responsible Persons";
          const available = isRecipients ? recipientAvailable : driveAvailable;
          const items = isRecipients ? recipients[name] || [] : drives[name]?.destinations || [];
          const configured = items.length > 0 || (!isRecipients && drives[name]?.fallback);
          return <div className="um-route-row" key={name}><div><strong>{name}</strong><p>{available ? items.length ? items.map((item) => item.name && item.email ? `${item.name} (${item.email})` : item.name || item.email).join(", ") : isRecipients ? "No recipients configured" : "No destinations configured" : "Configuration unavailable"}</p></div>
            <span className="um-count">{available ? `${items.length} ${isRecipients ? items.length === 1 ? "recipient" : "recipients" : items.length === 1 ? "destination" : "destinations"}` : "—"}</span>
            <Status label={available ? configured ? "Configured" : "Not configured" : "Unavailable"} good={available && !!configured} />
            <button type="button" className="pm-button pm-small" onClick={() => setDialog({ kind: tab === "Responsible Persons" ? "recipients" : "drive", region: name })}>Manage</button></div>;
        })}</div>
      </section>
    </>}
    {dialog?.kind === "add" && <Dialog title="Add User" onClose={() => close()}><UserDialog regions={regions} busy={busy} regionsUnavailable={regionsUnavailable} serverMessage={message} onClose={close} onSave={onCreate} /></Dialog>}
    {dialog?.kind === "edit" && <Dialog title="Edit User" onClose={() => close()}><UserDialog user={dialog.user} regions={regions} busy={busy} regionsUnavailable={regionsUnavailable} serverMessage={message} onClose={close} onSave={(values) => onEdit(dialog.user, values)} /></Dialog>}
    {dialog?.kind === "recipients" && <Dialog title={`Manage recipients — ${dialog.region}`} onClose={() => close()}><RecipientDialog region={dialog.region} initial={recipients[dialog.region] || []} users={users} preview={preview} available={recipientAvailable} onClose={() => close()} onSave={(items, confirmEmpty, expectedIds) => saveRoute("recipients", items, confirmEmpty, expectedIds)} onTest={onTestRecipients} /></Dialog>}
    {dialog?.kind === "drive" && <Dialog title={`Manage Drive folders — ${dialog.region}`} onClose={() => close()}><DriveDialog initial={drives[dialog.region]?.destinations || []} initialFallback={!!drives[dialog.region]?.fallback} preview={preview} available={driveAvailable} onClose={() => close()} onSave={saveDrive} onValidate={onValidateDrive} /></Dialog>}
  </main>;
}
