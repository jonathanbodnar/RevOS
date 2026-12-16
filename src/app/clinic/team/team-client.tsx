"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { trackEvent } from "@/components/track";
import { CLINIC_ROLE_LABEL, CLINIC_ROLE_SUMMARY, TEAM_ROLES, type TeamRole } from "@/lib/roles";

type Member = {
  id: string;
  name: string | null;
  email: string;
  isActive: boolean;
  createdAt: string;
  /** Their role at this clinic: clinic admin or front desk. */
  role: TeamRole;
  /** Set when this login is shared with other clinics; RevOS manages it. */
  elsewhere: string | null;
};

/** The role picker, with what the picked role can do in plain words. */
function RoleField({
  value,
  onChange,
  disabled,
  note,
}: {
  value: TeamRole;
  onChange: (role: TeamRole) => void;
  disabled?: boolean;
  note?: string;
}) {
  return (
    <div>
      <label className="label" htmlFor="team-role">
        Role
      </label>
      <select
        id="team-role"
        className="input"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as TeamRole)}
      >
        {TEAM_ROLES.map((r) => (
          <option key={r} value={r}>
            {CLINIC_ROLE_LABEL[r]}
          </option>
        ))}
      </select>
      <p className="text-xs text-slate-500 mt-1">{note ?? `${CLINIC_ROLE_SUMMARY[value]}.`}</p>
    </div>
  );
}

export function TeamClient({
  members,
  currentUserId,
}: {
  members: Member[];
  currentUserId: string;
}) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [editingMember, setEditingMember] = useState<Member | null>(null);

  // Add member form state
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<TeamRole>("CLINIC_ADMIN");
  const [formError, setFormError] = useState<string | null>(null);
  const [formLoading, setFormLoading] = useState(false);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormLoading(true);
    const res = await fetch("/api/clinic/team", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, email, password, role }),
    }).catch(() => null);
    setFormLoading(false);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const message = d?.error || "Failed to add team member.";
      setFormError(message);
      trackEvent("ui.clinic_team.error", { target: "add", detail: message });
      return;
    }
    setAdding(false);
    setName("");
    setEmail("");
    setPassword("");
    setRole("CLINIC_ADMIN");
    router.refresh();
  }

  async function handleRemove(id: string, memberEmail: string) {
    if (!confirm(`Remove ${memberEmail} from this clinic? They will no longer be able to log in.`)) {
      trackEvent("ui.clinic_team.cancel", { target: id, detail: "remove" });
      return;
    }
    setRemovingId(id);
    const res = await fetch(`/api/clinic/team/${id}`, { method: "DELETE" }).catch(() => null);
    setRemovingId(null);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const message = d?.error || "Failed to remove team member.";
      trackEvent("ui.clinic_team.error", { target: id, detail: `remove: ${message}` });
      alert(message);
      return;
    }
    router.refresh();
  }

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">Team</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Clinic admins have the same access as you: patients, transactions,
            subscriptions, payment links, the team and settings. The front desk
            only adds and runs patients&apos; cards: one-time charges and holds,
            no refunds, plans or settings.
          </p>
        </div>
        <button
          className="btn-primary"
          onClick={() => {
            trackEvent("ui.clinic_team.open", { detail: "add" });
            setAdding(true);
          }}
        >
          + Add member
        </button>
      </div>

      {adding && (
        <div className="card-pad max-w-md">
          <h3 className="text-sm font-semibold text-slate-900 mb-4">
            Add team member
          </h3>
          <form onSubmit={handleAdd} className="space-y-3">
            <div>
              <label className="label">Full name</label>
              <input
                className="input"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Jane Smith"
              />
            </div>
            <div>
              <label className="label">Email</label>
              <input
                className="input"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="jane@example.com"
              />
            </div>
            <div>
              <label className="label">Password</label>
              <input
                className="input"
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Minimum 8 characters"
              />
            </div>
            <RoleField
              value={role}
              onChange={(r) => {
                trackEvent("ui.clinic_team.role", { detail: `add:${r}` });
                setRole(r);
              }}
            />
            {formError && (
              <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">
                {formError}
              </div>
            )}
            <div className="flex gap-3 pt-1">
              <button
                type="button"
                className="btn-secondary flex-1"
                onClick={() => {
                  trackEvent("ui.clinic_team.cancel", { detail: "add" });
                  setAdding(false);
                  setFormError(null);
                }}
                disabled={formLoading}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary flex-1"
                disabled={formLoading}
              >
                {formLoading ? "Adding…" : "Add member"}
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="card overflow-hidden">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Status</th>
              <th>Added</th>
              <th className="text-right pr-4">Actions</th>
            </tr>
          </thead>
          <tbody>
            {members.length === 0 && (
              <tr>
                <td colSpan={6} className="text-center text-slate-500 py-10">
                  No team members yet.
                </td>
              </tr>
            )}
            {members.map((m) => (
              <tr key={m.id}>
                <td className="font-medium text-slate-900">
                  {m.name || "—"}
                  {m.id === currentUserId && (
                    <span className="ml-2 badge-indigo text-xs">You</span>
                  )}
                  {m.elsewhere && (
                    <span className="block text-xs font-normal text-slate-400 mt-0.5">
                      {m.elsewhere}
                    </span>
                  )}
                </td>
                <td className="text-slate-600">{m.email}</td>
                <td>
                  <span className={m.role === "FRONT_DESK" ? "badge-yellow" : "badge-slate"}>
                    {CLINIC_ROLE_LABEL[m.role]}
                  </span>
                  <span className="block text-xs text-slate-400 mt-0.5 max-w-[16rem]">
                    {CLINIC_ROLE_SUMMARY[m.role]}
                  </span>
                </td>
                <td>
                  <span className={m.isActive ? "badge-green" : "badge-slate"}>
                    {m.isActive ? "Active" : "Inactive"}
                  </span>
                </td>
                <td className="text-slate-500 text-xs">{m.createdAt}</td>
                <td className="text-right pr-4">
                  {m.elsewhere ? (
                    <span className="text-xs text-slate-400">Managed by RevOS</span>
                  ) : (
                    <div className="inline-flex gap-1 items-center">
                      {m.isActive && (
                        <button
                          className="btn-ghost text-xs"
                          onClick={() => {
                            trackEvent("ui.clinic_team.open", { target: m.id, detail: "edit" });
                            setEditingMember(m);
                          }}
                        >
                          Edit
                        </button>
                      )}
                      {m.id !== currentUserId && m.isActive && (
                        <button
                          className="btn-ghost text-red-600 hover:bg-red-50 text-xs disabled:opacity-40"
                          disabled={removingId === m.id}
                          onClick={() => handleRemove(m.id, m.email)}
                        >
                          {removingId === m.id ? "Removing…" : "Remove"}
                        </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editingMember && (
        <EditMemberModal
          member={editingMember}
          isSelf={editingMember.id === currentUserId}
          onClose={() => {
            trackEvent("ui.clinic_team.cancel", { target: editingMember.id, detail: "edit" });
            setEditingMember(null);
          }}
          onSaved={() => {
            setEditingMember(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}

function EditMemberModal({
  member,
  isSelf,
  onClose,
  onSaved,
}: {
  member: Member;
  isSelf: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(member.name ?? "");
  const [email, setEmail] = useState(member.email);
  // Password is optional on edit — leave blank to keep the existing password.
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<TeamRole>(member.role);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    // Only send fields that changed; password only if non-empty.
    const body: { name?: string; email?: string; password?: string; role?: TeamRole } = {};
    if (name.trim() !== (member.name ?? "")) body.name = name.trim();
    if (email.trim().toLowerCase() !== member.email) body.email = email.trim();
    if (password.length > 0) {
      if (password.length < 8) {
        setError("Password must be at least 8 characters.");
        return;
      }
      body.password = password;
    }
    if (role !== member.role) body.role = role;

    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }

    setLoading(true);
    const res = await fetch(`/api/clinic/team/${member.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    setLoading(false);
    if (!res?.ok) {
      const d = (await res?.json().catch(() => ({}))) as { error?: string } | undefined;
      const message = d?.error || "Failed to update team member.";
      setError(message);
      trackEvent("ui.clinic_team.error", { target: member.id, detail: `edit: ${message}` });
      return;
    }
    onSaved();
  }

  return (
    <div
      className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-base font-semibold text-slate-900 mb-1">
          Edit team member
        </h3>
        <p className="text-xs text-slate-500 mb-4">
          Update their name, email, role, or set a new password. Leave the
          password field blank to keep the existing password.
        </p>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="label">Full name</label>
            <input
              className="input"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label className="label">Email</label>
            <input
              className="input"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <RoleField
            value={role}
            disabled={isSelf}
            note={isSelf ? "You can't change your own role." : undefined}
            onChange={(r) => {
              trackEvent("ui.clinic_team.role", { target: member.id, detail: `edit:${r}` });
              setRole(r);
            }}
          />
          <div>
            <label className="label">New password</label>
            <input
              className="input"
              type="password"
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Leave blank to keep current password"
              autoComplete="new-password"
            />
            <p className="text-xs text-slate-400 mt-1">
              Minimum 8 characters. The new password takes effect on their next
              login. A new role takes effect on their next page load.
            </p>
          </div>
          {error && (
            <div className="text-sm text-red-600 bg-red-50 border border-red-100 rounded-md px-3 py-2">
              {error}
            </div>
          )}
          <div className="flex gap-3 pt-1">
            <button
              type="button"
              className="btn-secondary flex-1"
              onClick={onClose}
              disabled={loading}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary flex-1"
              disabled={loading}
            >
              {loading ? "Saving…" : "Save changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
