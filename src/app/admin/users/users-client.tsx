"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { trackEvent } from "@/components/track";
import {
  CLINIC_ROLE_LABEL,
  CLINIC_ROLE_SUMMARY,
  CLINIC_STAFF_ROLES,
  isClinicStaffRole,
  type ClinicStaffRole,
} from "@/lib/roles";

type ClinicRole = ClinicStaffRole;
type Membership = { clinicId: string; clinicName: string; role: string };

type UserRow = {
  id: string;
  name: string | null;
  email: string;
  role: string;
  roleLabel: string;
  isActive: boolean;
  clinicId: string | null;
  clinicName: string | null;
  /** Other clinics a clinic admin or provider also works at. */
  memberships: Membership[];
  assignmentCount: number;
  callCenterClinicIds: string[];
  isCallDirector: boolean;
  flashClinicIds: string[];
  implementorId: string | null;
};

// The roles a person holds at a clinic (home or "Also works at").
const CLINIC_ROLES: { value: ClinicRole; label: string }[] = CLINIC_STAFF_ROLES.map((value) => ({
  value,
  label: CLINIC_ROLE_LABEL[value],
}));
const clinicRoleLabel = (role: string) => CLINIC_ROLES.find((r) => r.value === role)?.label ?? role;
const isClinicRole = (role: string): role is ClinicRole => isClinicStaffRole(role);

const ROLES = [
  { value: "CLINIC_ADMIN", label: "Clinic admin" },
  { value: "PROVIDER", label: "Provider" },
  { value: "FRONT_DESK", label: "Front desk" },
  { value: "BILLING_DEPT", label: "Billing dept" },
  { value: "CALL_AGENT", label: "Call center" },
  { value: "IMPLEMENTOR", label: "Implementor" },
];

export function UsersClient({
  users,
  clinics,
  implementors,
}: {
  users: UserRow[];
  clinics: { id: string; name: string }[];
  implementors: { id: string; name: string; isActive: boolean }[];
}) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
    role: "CLINIC_ADMIN",
    clinicId: "",
    clinicIds: [] as string[],
    isCallDirector: false,
    // IMPLEMENTOR: "" = the implementor with this user's name (created if new).
    implementorId: "",
  });
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; clinicIds: string[]; isCallDirector: boolean } | null>(null);
  const [editingFlash, setEditingFlash] = useState<{ id: string; clinicIds: string[]; implementorId: string } | null>(null);
  const [editingClinics, setEditingClinics] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const needsClinic = isClinicRole(form.role);
  const isAgent = form.role === "CALL_AGENT";
  const isImplementor = form.role === "IMPLEMENTOR";

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const res = await fetch("/api/admin/users", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...form,
        clinicId: needsClinic ? form.clinicId : null,
        clinicIds: isAgent || isImplementor ? form.clinicIds : undefined,
        isCallDirector: isAgent ? form.isCallDirector : undefined,
        implementorId: isImplementor ? form.implementorId || null : undefined,
      }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const message = d?.error || "Could not create user.";
      setError(message);
      // The user itself is logged by the route (user.create).
      trackEvent("ui.admin_users.error", { target: form.role, detail: message });
      return;
    }
    setForm({ name: "", email: "", password: "", role: "CLINIC_ADMIN", clinicId: "", clinicIds: [], isCallDirector: false, implementorId: "" });
    startTransition(() => router.refresh());
  }

  async function saveAccess() {
    if (!editing) return;
    setError(null);
    const res = await fetch(`/api/admin/users/${editing.id}/call-center`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinicIds: editing.clinicIds, isCallDirector: editing.isCallDirector }),
    });
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setError(d.error || "Could not save clinics.");
      return;
    }
    setEditing(null);
    startTransition(() => router.refresh());
  }

  async function saveFlashAccess() {
    if (!editingFlash) return;
    setError(null);
    const res = await fetch(`/api/admin/users/${editingFlash.id}/flash`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clinicIds: editingFlash.clinicIds, implementorId: editingFlash.implementorId || null }),
    });
    if (!res.ok) {
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setError(d.error || "Could not save clinics.");
      return;
    }
    setEditingFlash(null);
    startTransition(() => router.refresh());
  }

  const implementorName = (id: string | null) => implementors.find((i) => i.id === id)?.name ?? null;

  const implementorSelect = (value: string, onChange: (id: string) => void, emptyLabel: string) => (
    <select className="input mt-2" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{emptyLabel}</option>
      {implementors.map((i) => (
        <option key={i.id} value={i.id}>
          {i.name}
          {i.isActive ? "" : " (inactive)"}
        </option>
      ))}
    </select>
  );

  const clinicChecks = (selected: string[], onChange: (ids: string[]) => void) => (
    <div className="max-h-44 overflow-y-auto rounded-lg border border-line p-2 space-y-1">
      {clinics.map((c) => (
        <label key={c.id} className="flex items-center gap-2 text-sm text-ink px-1 py-0.5">
          <input
            type="checkbox"
            checked={selected.includes(c.id)}
            onChange={(e) =>
              onChange(e.target.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id))
            }
          />
          {c.name}
        </label>
      ))}
    </div>
  );

  const directorCheck = (checked: boolean, onChange: (v: boolean) => void) => (
    <label className="flex items-start gap-2 text-sm text-ink mt-2">
      <input type="checkbox" className="mt-0.5" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        Director
        <span className="block text-xs text-slate-500">Sees the Team report for these clinics and sets the goals.</span>
      </span>
    </label>
  );

  async function toggleActive(u: UserRow) {
    const res = await fetch(`/api/admin/users/${u.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !u.isActive }),
    });
    if (res.ok) startTransition(() => router.refresh());
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <form onSubmit={create} className="card-pad space-y-3 h-fit">
        <h3 className="text-sm font-semibold text-slate-900">Add a user</h3>
        <div>
          <label className="label">Name</label>
          <input
            className="input"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </div>
        <div>
          <label className="label">Email</label>
          <input
            type="email"
            className="input"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
            required
          />
        </div>
        <div>
          <label className="label">Temporary password</label>
          <input
            type="text"
            className="input"
            value={form.password}
            minLength={8}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
            required
          />
          <p className="text-xs text-slate-400 mt-1">Min 8 characters.</p>
        </div>
        <div>
          <label className="label">Role</label>
          <select
            className="input"
            value={form.role}
            onChange={(e) => {
              trackEvent("ui.admin_users.role", { detail: e.target.value });
              setForm({ ...form, role: e.target.value });
            }}
          >
            {ROLES.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          {isClinicRole(form.role) && (
            <p className="text-xs text-slate-400 mt-1">{CLINIC_ROLE_SUMMARY[form.role]}.</p>
          )}
        </div>
        {needsClinic && (
          <div>
            <label className="label">Clinic</label>
            <select
              className="input"
              value={form.clinicId}
              onChange={(e) => setForm({ ...form, clinicId: e.target.value })}
              required
            >
              <option value="">Select a clinic…</option>
              {clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}
        {isAgent && (
          <div>
            <label className="label">Clinics they call for</label>
            {clinicChecks(form.clinicIds, (ids) => setForm({ ...form, clinicIds: ids }))}
            {directorCheck(form.isCallDirector, (v) => setForm({ ...form, isCallDirector: v }))}
          </div>
        )}
        {isImplementor && (
          <div>
            <label className="label">Clinics they run consults at</label>
            {clinicChecks(form.clinicIds, (ids) => setForm({ ...form, clinicIds: ids }))}
            <label className="label mt-3">Implementor record</label>
            {implementorSelect(form.implementorId, (id) => setForm({ ...form, implementorId: id }), "Same name as this user (added if new)")}
            <p className="text-xs text-slate-400 mt-1">
              Their flash reports and commission count under this implementor. They sign in straight to the daily flash report and see nothing else.
            </p>
          </div>
        )}
        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">
            {error}
          </div>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "Creating…" : "Create user"}
        </button>
      </form>

      <div className="lg:col-span-2 card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th>Clinic</th>
                <th>Status</th>
                <th className="text-right pr-4">·</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.isActive ? undefined : "opacity-60"}>
                  <td className="font-medium text-slate-900">{u.name || "—"}</td>
                  <td className="text-slate-600">{u.email}</td>
                  <td>
                    <span className="badge-slate">{u.roleLabel}</span>
                    {u.role === "CALL_AGENT" && u.isCallDirector && <span className="badge-indigo ml-1">Director</span>}
                    {u.role === "IMPLEMENTOR" && (
                      <span className="block text-xs text-slate-400 mt-0.5">
                        {implementorName(u.implementorId) ?? "No implementor record"}
                      </span>
                    )}
                    {u.role === "PROVIDER" && (
                      <span className="text-xs text-slate-400 ml-1">
                        {u.assignmentCount} patient
                        {u.assignmentCount === 1 ? "" : "s"}
                      </span>
                    )}
                  </td>
                  <td className="text-slate-600">
                    {u.role === "CALL_AGENT" ? (
                      editing?.id === u.id ? (
                        <div className="space-y-2 min-w-[220px]">
                          {clinicChecks(editing.clinicIds, (ids) => setEditing({ ...editing, clinicIds: ids }))}
                          {directorCheck(editing.isCallDirector, (v) => setEditing({ ...editing, isCallDirector: v }))}
                          <div className="flex gap-2">
                            <button className="btn-primary !py-1 !px-3 text-xs" onClick={saveAccess} disabled={!editing.clinicIds.length}>
                              Save
                            </button>
                            <button className="btn-ghost !py-1 !px-3 text-xs" onClick={() => setEditing(null)}>
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          className="text-left hover:underline"
                          onClick={() => setEditing({ id: u.id, clinicIds: u.callCenterClinicIds, isCallDirector: u.isCallDirector })}
                        >
                          {u.callCenterClinicIds.length
                            ? clinics.filter((c) => u.callCenterClinicIds.includes(c.id)).map((c) => c.name).join(", ")
                            : "No clinics"}
                          <span className="text-xs text-slate-400 ml-1">Edit</span>
                        </button>
                      )
                    ) : u.role === "IMPLEMENTOR" ? (
                      editingFlash?.id === u.id ? (
                        <div className="space-y-2 min-w-[220px]">
                          {clinicChecks(editingFlash.clinicIds, (ids) => setEditingFlash({ ...editingFlash, clinicIds: ids }))}
                          {implementorSelect(
                            editingFlash.implementorId,
                            (id) => setEditingFlash({ ...editingFlash, implementorId: id }),
                            "No implementor record",
                          )}
                          <div className="flex gap-2">
                            <button className="btn-primary !py-1 !px-3 text-xs" onClick={saveFlashAccess} disabled={!editingFlash.clinicIds.length}>
                              Save
                            </button>
                            <button className="btn-ghost !py-1 !px-3 text-xs" onClick={() => setEditingFlash(null)}>
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          className="text-left hover:underline"
                          onClick={() => setEditingFlash({ id: u.id, clinicIds: u.flashClinicIds, implementorId: u.implementorId ?? "" })}
                        >
                          {u.flashClinicIds.length
                            ? clinics.filter((c) => u.flashClinicIds.includes(c.id)).map((c) => c.name).join(", ")
                            : "No clinics"}
                          <span className="text-xs text-slate-400 ml-1">Edit</span>
                        </button>
                      )
                    ) : isClinicRole(u.role) && u.clinicId ? (
                      editingClinics === u.id ? (
                        <ClinicsEditor
                          user={u}
                          clinics={clinics}
                          onCancel={() => {
                            trackEvent("ui.admin_user_clinics.cancel", { target: u.id });
                            setEditingClinics(null);
                          }}
                          onSaved={() => {
                            setEditingClinics(null);
                            startTransition(() => router.refresh());
                          }}
                        />
                      ) : (
                        <button
                          className="text-left hover:underline"
                          onClick={() => {
                            trackEvent("ui.admin_user_clinics.open", { target: u.id });
                            setEditingClinics(u.id);
                          }}
                        >
                          {u.clinicName || "—"}
                          {u.memberships.length > 0 && <span className="text-xs text-slate-400 ml-1">(home)</span>}
                          {u.memberships.map((m) => (
                            <span key={m.clinicId} className="block text-xs text-slate-500 mt-0.5">
                              Also {m.clinicName} · {clinicRoleLabel(m.role)}
                            </span>
                          ))}
                          <span className="block text-xs text-slate-400 mt-0.5">Edit clinics</span>
                        </button>
                      )
                    ) : (
                      u.clinicName || "—"
                    )}
                  </td>
                  <td>
                    <span className={u.isActive ? "badge-green" : "badge-slate"}>
                      {u.isActive ? "active" : "inactive"}
                    </span>
                  </td>
                  <td className="text-right pr-4">
                    {u.role !== "SUPER_ADMIN" && (
                      <button
                        className="text-xs text-slate-500 hover:text-slate-800 hover:underline"
                        onClick={() => toggleActive(u)}
                      >
                        {u.isActive ? "Deactivate" : "Reactivate"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/**
 * A clinic admin's or provider's clinics: the home clinic and role, and the
 * clinics they also work at with a role at each. Saving replaces the list
 * (PUT /api/admin/users/[id]/clinics); the person sees the change on their
 * next page load and switches clinics in their sidebar.
 */
function ClinicsEditor({
  user,
  clinics,
  onCancel,
  onSaved,
}: {
  user: UserRow;
  clinics: { id: string; name: string }[];
  onCancel: () => void;
  onSaved: () => void;
}) {
  const oldHome = user.clinicId ?? "";
  const [homeClinicId, setHomeClinicId] = useState(oldHome);
  const [homeRole, setHomeRole] = useState<ClinicRole>(isClinicRole(user.role) ? user.role : "PROVIDER");
  const [keepOldHome, setKeepOldHome] = useState(false);
  const [list, setList] = useState<{ clinicId: string; role: ClinicRole }[]>(
    user.memberships.map((m) => ({ clinicId: m.clinicId, role: isClinicRole(m.role) ? m.role : "PROVIDER" })),
  );
  const [addId, setAddId] = useState("");
  const [addRole, setAddRole] = useState<ClinicRole>("PROVIDER");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Names for every clinic shown, including inactive ones they still work at.
  const names = new Map(clinics.map((c) => [c.id, c.name]));
  if (user.clinicId && user.clinicName) names.set(user.clinicId, user.clinicName);
  for (const m of user.memberships) names.set(m.clinicId, m.clinicName);
  const nameOf = (id: string) => names.get(id) ?? "Unknown clinic";
  const homeOptions = clinics.some((c) => c.id === oldHome) ? clinics : [{ id: oldHome, name: nameOf(oldHome) }, ...clinics];

  const homeMoved = homeClinicId !== oldHome;
  // The new home counts on its own, and the old one follows the checkbox.
  const others = list.filter((m) => m.clinicId !== homeClinicId && !(homeMoved && m.clinicId === oldHome));
  const addable = clinics.filter((c) => c.id !== homeClinicId && c.id !== oldHome && !others.some((m) => m.clinicId === c.id));

  function pickHome(id: string) {
    setHomeClinicId(id);
    // Moving home to a clinic they already work at keeps their role there.
    const there = list.find((m) => m.clinicId === id);
    if (there) setHomeRole(there.role);
    else if (id === oldHome && isClinicRole(user.role)) setHomeRole(user.role);
  }

  async function save() {
    setBusy(true);
    setError(null);
    const res = await fetch(`/api/admin/users/${user.id}/clinics`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        homeClinicId,
        homeRole,
        keepOldHome: homeMoved ? keepOldHome : undefined,
        clinics: others,
      }),
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const message = d?.error || "Could not save clinics.";
      setError(message);
      trackEvent("ui.admin_user_clinics.error", { target: user.id, detail: message });
      return;
    }
    onSaved();
  }

  const roleSelect = (value: ClinicRole, onChange: (r: ClinicRole) => void, label: string) => (
    <select
      aria-label={label}
      className="input !w-auto !py-1 !px-2 text-xs"
      value={value}
      onChange={(e) => onChange(e.target.value as ClinicRole)}
    >
      {CLINIC_ROLES.map((r) => (
        <option key={r.value} value={r.value}>
          {r.label}
        </option>
      ))}
    </select>
  );

  return (
    <div className="space-y-3 min-w-[300px]">
      <div>
        <label className="label">Home clinic</label>
        <div className="flex items-center gap-2">
          <select
            aria-label="Home clinic"
            className="input !py-1 !px-2 text-xs"
            value={homeClinicId}
            onChange={(e) => pickHome(e.target.value)}
          >
            {homeOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {roleSelect(homeRole, setHomeRole, "Role at home clinic")}
        </div>
        {homeMoved && (
          <label className="flex items-start gap-2 text-xs text-ink mt-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={keepOldHome}
              onChange={(e) => setKeepOldHome(e.target.checked)}
            />
            <span>
              Keep {nameOf(oldHome)} as a clinic they also work at ({clinicRoleLabel(user.role)})
              <span className="block text-slate-500">
                Unticked, they lose access to {nameOf(oldHome)} on their next page load.
              </span>
            </span>
          </label>
        )}
      </div>

      <div>
        <label className="label">Also works at</label>
        {others.length === 0 && <p className="text-xs text-slate-400">No other clinics.</p>}
        <div className="space-y-1">
          {others.map((m) => (
            <div key={m.clinicId} className="flex items-center gap-2">
              <span className="flex-1 min-w-0 truncate text-sm">{nameOf(m.clinicId)}</span>
              {roleSelect(
                m.role,
                (r) => setList(list.map((x) => (x.clinicId === m.clinicId ? { ...x, role: r } : x))),
                `Role at ${nameOf(m.clinicId)}`,
              )}
              <button
                type="button"
                className="text-xs text-red-600 hover:underline"
                onClick={() => setList(list.filter((x) => x.clinicId !== m.clinicId))}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        {addable.length > 0 && (
          <div className="flex items-center gap-2 mt-2">
            <select
              aria-label="Add a clinic"
              className="input !py-1 !px-2 text-xs"
              value={addId}
              onChange={(e) => setAddId(e.target.value)}
            >
              <option value="">Add a clinic…</option>
              {addable.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            {roleSelect(addRole, setAddRole, "Role at the added clinic")}
            <button
              type="button"
              className="btn-secondary !py-1 !px-3 text-xs"
              disabled={!addId}
              onClick={() => {
                setList([...list.filter((x) => x.clinicId !== addId), { clinicId: addId, role: addRole }]);
                setAddId("");
              }}
            >
              Add
            </button>
          </div>
        )}
      </div>

      {error && <p className="text-xs text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button className="btn-primary !py-1 !px-3 text-xs" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button className="btn-ghost !py-1 !px-3 text-xs" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}
