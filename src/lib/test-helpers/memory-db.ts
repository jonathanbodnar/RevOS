/**
 * A small in-memory stand-in for the Prisma models a test names, on top of
 * isolatePrisma() (every other model still throws). Supports the query shapes
 * the app uses: equality, null, Dates, `in`/`notIn`/`not`/`gt(e)`/`lt(e)`/
 * `startsWith`/`contains`, OR/AND/NOT, compound unique keys, orderBy, take,
 * groupBy with _count, unique constraints (P2002) and $transaction.
 * `select`/`include` are ignored: rows come back whole.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";

type Row = Record<string, unknown>;
type Where = Record<string, unknown> | undefined;

type ModelSpec = {
  /** Primary key field (default "id"). */
  key?: string;
  /** Unique fields (single or compound) besides the key. */
  unique?: string[][];
  defaults?: (now: Date) => Row;
};

const SPECS: Record<string, ModelSpec> = {
  smsMessage: {
    unique: [["telnyxMessageId"]],
    defaults: () => ({
      status: "queued",
      clinicId: null,
      leadId: null,
      customerId: null,
      refAt: null,
      fromNumber: null,
      skipReason: null,
      sendAfter: null,
      telnyxMessageId: null,
      error: null,
      sentById: null,
      sentAt: null,
    }),
  },
  smsConsent: { key: "phone", defaults: () => ({ appointments: false, marketing: false, billing: false, optedOutAt: null }) },
  callCenterSettings: {
    defaults: () => ({
      smsEnabled: false,
      marketingEnabled: false,
      smsFromNumber: null,
      telnyxMessagingProfileId: null,
      smsHelpText: null,
    }),
  },
  auditLog: { defaults: () => ({ actorId: null, actorRole: null, clinicId: null, targetType: null, targetId: null, metadata: null }) },
  lead: {
    unique: [["clinicId", "phone"]],
    defaults: () => ({
      stage: "new",
      apptAt: null,
      confirmedAt: null,
      needsTextDay: null,
      firstName: null,
      lastName: null,
      confirm48Day: null,
      confirm24Day: null,
      confirmDayOfDay: null,
    }),
  },
  leadActivity: { defaults: (now) => ({ at: now, userId: null, touch: null, scheduledAt: null, note: null, callId: null }) },
  clinicIntegration: {
    unique: [["clinicId", "provider"]],
    defaults: () => ({ status: "connected", bookingsEnabled: false, bookingConfig: null, appointmentsSync: false, lastAppointmentsAt: null, appointmentsError: null, externalId: null }),
  },
  crmAppointment: {
    unique: [["clinicId", "provider", "externalId"]],
    defaults: (now) => ({ leadId: null, personExternalId: null, serviceName: null, isConsult: true, fromRevos: false, firstSeenAt: now, lastSeenAt: now, appliedKey: null, appliedAt: null }),
  },
  consultBooking: { defaults: () => ({ crmProvider: null, crmExternalId: null }) },
  clinic: { defaults: () => ({ isActive: true, address: null, city: null, state: null, zip: null, phone: null }) },
  clinicPhoneNumber: { unique: [["e164"]], defaults: () => ({ isDefault: true }) },
  callRules: { key: "clinicId" },
  user: {
    unique: [["email"]],
    defaults: () => ({ name: null, clinicId: null, isActive: true, lastClinicId: null }),
  },
  // @@id([userId, clinicId]); rows also get a generated `id`, which nothing reads.
  clinicMembership: { unique: [["userId", "clinicId"]], defaults: () => ({ createdById: null }) },
  // The flows (src/lib/flows/) and the billing records they read.
  clinicFlowSettings: {
    key: "clinicId",
    defaults: () => ({
      pausedFlows: [],
      templatesJson: null,
      preChargeDays: null,
      cardRequestDays: [],
      lateCancelHours: null,
      noShowFeeCents: null,
      winBackDays: null,
      winBackSecondDays: null,
      reminderDaysBefore: null,
      reminderMinute: null,
      dayOfMinute: null,
      callScript: null,
      updatedById: null,
    }),
  },
  flowEvent: { unique: [["key"]], defaults: () => ({ clinicId: null, customerId: null, leadId: null, smsId: null, detail: null }) },
  flowEnrollment: {
    unique: [["flow", "customerId", "refKey"]],
    defaults: () => ({ clinicId: null, leadId: null, step: 0, nextAt: null, status: "active", stopReason: null, lastTouchAt: null }),
  },
  noShowFee: {
    unique: [["leadId", "apptAt"]],
    defaults: () => ({
      customerId: null,
      status: "pending",
      attempts: 0,
      markedById: null,
      decidedById: null,
      decidedAt: null,
      paymentMethodId: null,
      chargeId: null,
      fortisTransactionId: null,
      error: null,
    }),
  },
  customer: { defaults: () => ({ clinicId: null, firstName: null, lastName: null, email: null, phone: null, isActive: true }) },
  subscription: {
    defaults: () => ({ clinicId: null, paymentMethodId: null, processor: "fortis", status: "active", nextPaymentOn: null, cancelledAt: null, cancelReason: null, consecutiveFailures: null }),
  },
  paymentSchedule: { defaults: () => ({ clinicId: null, paymentMethodId: null, processor: "fortis", status: "active" }) },
  paymentMethod: { unique: [["fortisAccountVaultId"]], defaults: () => ({ isActive: true, isDefault: false, lastDigits: null, fortisAccountVaultId: null, sourceType: "cc" }) },
  charge: { unique: [["fortisTransactionId"]], defaults: () => ({ clinicId: null, paymentMethodId: null, status: "paid", description: null }) },
  checkoutSession: { unique: [["token"]], defaults: () => ({ clinicId: null, customerId: null, status: "open", metadataJson: null }) },
  flashConsult: { defaults: () => ({ customerId: null, status: null }) },
};

let seq = 0;
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v);
const val = (v: unknown) => (v instanceof Date ? v.getTime() : v);
const eq = (a: unknown, b: unknown) => val(a) === val(b);
function cmp(a: unknown, b: unknown): number {
  const x = val(a) as number | string;
  const y = val(b) as number | string;
  return x < y ? -1 : x > y ? 1 : 0;
}

function fieldMatches(v: unknown, c: Record<string, unknown>): boolean {
  for (const [op, x] of Object.entries(c)) {
    if (x === undefined) continue;
    switch (op) {
      case "equals":
        if (!eq(v, x)) return false;
        break;
      case "in":
        if (!(x as unknown[]).some((y) => eq(v, y))) return false;
        break;
      case "notIn":
        if ((x as unknown[]).some((y) => eq(v, y))) return false;
        break;
      case "not":
        if (x === null) {
          if (v === null || v === undefined) return false;
        } else if (isPlainObject(x)) {
          if (fieldMatches(v, x)) return false;
        } else if (eq(v, x)) return false;
        break;
      case "gt":
        if (v == null || cmp(v, x) <= 0) return false;
        break;
      case "gte":
        if (v == null || cmp(v, x) < 0) return false;
        break;
      case "lt":
        if (v == null || cmp(v, x) >= 0) return false;
        break;
      case "lte":
        if (v == null || cmp(v, x) > 0) return false;
        break;
      case "startsWith":
        if (typeof v !== "string" || !v.startsWith(String(x))) return false;
        break;
      case "contains":
        if (typeof v !== "string" || !v.toLowerCase().includes(String(x).toLowerCase())) return false;
        break;
      case "mode":
        break;
      default:
        throw new Error(`memory-db: unsupported filter ${op}`);
    }
  }
  return true;
}

export function matches(row: Row, where: Where): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (k === "OR") {
      if (!(cond as Where[]).some((w) => matches(row, w))) return false;
      continue;
    }
    if (k === "AND") {
      if (!(Array.isArray(cond) ? cond : [cond]).every((w) => matches(row, w as Where))) return false;
      continue;
    }
    if (k === "NOT") {
      if ((Array.isArray(cond) ? cond : [cond]).some((w) => matches(row, w as Where))) return false;
      continue;
    }
    const v = row[k];
    if (cond === null) {
      if (v !== null && v !== undefined) return false;
      continue;
    }
    if (isPlainObject(cond)) {
      // A compound unique key ({ clinicId_phone: { clinicId, phone } }).
      if (!(k in row) && k.includes("_")) {
        if (!matches(row, cond)) return false;
        continue;
      }
      if (!fieldMatches(v, cond)) return false;
      continue;
    }
    if (!eq(v, cond)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  const list = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Record<string, "asc" | "desc">[];
  if (!list.length) return rows;
  return [...rows].sort((a, b) => {
    for (const o of list) {
      const [k, dir] = Object.entries(o)[0];
      const c = cmp(a[k] ?? "", b[k] ?? "");
      if (c) return dir === "desc" ? -c : c;
    }
    return 0;
  });
}

export type MemoryDb = {
  tables: Record<string, Row[]>;
  rows: (model: string, where?: Where) => Row[];
};

/**
 * Install in-memory delegates for these models (call after isolatePrisma(),
 * whose restore puts the real ones back). `now` stamps createdAt/updatedAt.
 */
export function memoryDb(models: string[], opts: { now?: () => Date; seed?: Record<string, Row[]> } = {}): MemoryDb {
  const now = opts.now ?? (() => new Date());
  const tables: Record<string, Row[]> = {};

  for (const model of models) {
    const spec = SPECS[model] ?? {};
    const key = spec.key ?? "id";
    const table: Row[] = (tables[model] = []);
    const uniqueSets = [[key], ...(spec.unique ?? [])];

    const checkUnique = (row: Row, except?: Row) => {
      for (const fields of uniqueSets) {
        if (fields.some((f) => row[f] === null || row[f] === undefined)) continue;
        const clash = table.find((r) => r !== except && fields.every((f) => eq(r[f], row[f])));
        if (clash) {
          throw new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on ${fields.join(", ")}`, {
            code: "P2002",
            clientVersion: "test",
            meta: { target: fields },
          });
        }
      }
    };
    const build = (data: Row): Row => {
      const t = now();
      const row: Row = { ...(spec.defaults?.(t) ?? {}), createdAt: t, updatedAt: t, ...data };
      if (key === "id" && !row.id) row.id = `${model}-${++seq}`;
      return row;
    };
    const apply = (row: Row, data: Row) => {
      const next = { ...row };
      for (const [k, v] of Object.entries(data)) {
        if (v === undefined) continue;
        if (isPlainObject(v) && "increment" in v) next[k] = Number(next[k] ?? 0) + Number(v.increment);
        else next[k] = v;
      }
      next.updatedAt = now();
      return next;
    };
    const find = (where: Where) => table.filter((r) => matches(r, where));

    const delegate = {
      findUnique: async (a: { where: Where }) => find(a.where)[0] ?? null,
      findUniqueOrThrow: async (a: { where: Where }) => {
        const r = find(a.where)[0];
        if (!r) throw new Error(`memory-db: ${model} not found`);
        return r;
      },
      findFirst: async (a: { where?: Where; orderBy?: unknown } = {}) => sortRows(find(a.where), a.orderBy)[0] ?? null,
      findMany: async (a: { where?: Where; orderBy?: unknown; take?: number; skip?: number } = {}) => {
        const rows = sortRows(find(a.where), a.orderBy).slice(a.skip ?? 0);
        return a.take !== undefined ? rows.slice(0, a.take) : rows;
      },
      count: async (a: { where?: Where } = {}) => find(a.where).length,
      create: async (a: { data: Row }) => {
        const row = build(a.data);
        checkUnique(row);
        table.push(row);
        return row;
      },
      createMany: async (a: { data: Row[] }) => {
        for (const d of a.data) {
          const row = build(d);
          checkUnique(row);
          table.push(row);
        }
        return { count: a.data.length };
      },
      update: async (a: { where: Where; data: Row }) => {
        const row = find(a.where)[0];
        if (!row) throw new Prisma.PrismaClientKnownRequestError("Record not found", { code: "P2025", clientVersion: "test" });
        const next = apply(row, a.data);
        checkUnique(next, row);
        table[table.indexOf(row)] = next;
        return next;
      },
      updateMany: async (a: { where?: Where; data: Row }) => {
        const hits = find(a.where);
        for (const row of hits) table[table.indexOf(row)] = apply(row, a.data);
        return { count: hits.length };
      },
      upsert: async (a: { where: Where; create: Row; update: Row }) => {
        const row = find(a.where)[0];
        if (row) {
          const next = apply(row, a.update);
          table[table.indexOf(row)] = next;
          return next;
        }
        const created = build(a.create);
        checkUnique(created);
        table.push(created);
        return created;
      },
      deleteMany: async (a: { where?: Where } = {}) => {
        const hits = find(a.where);
        for (const h of hits) table.splice(table.indexOf(h), 1);
        return { count: hits.length };
      },
      groupBy: async (a: { by: string[]; where?: Where; _count?: unknown }) => {
        const groups = new Map<string, Row[]>();
        for (const r of find(a.where)) {
          const k = JSON.stringify(a.by.map((f) => val(r[f])));
          groups.set(k, [...(groups.get(k) ?? []), r]);
        }
        return [...groups.values()].map((list) => ({
          ...Object.fromEntries(a.by.map((f) => [f, list[0][f]])),
          _count: { _all: list.length },
        }));
      },
    };
    Reflect.set(prisma, model, delegate);
  }

  for (const [model, rows] of Object.entries(opts.seed ?? {})) {
    for (const r of rows) {
      const spec = SPECS[model] ?? {};
      const t = now();
      tables[model].push({ ...(spec.defaults?.(t) ?? {}), createdAt: t, updatedAt: t, ...r });
    }
  }

  Reflect.set(prisma, "$transaction", async (arg: unknown) =>
    typeof arg === "function" ? (arg as (p: typeof prisma) => unknown)(prisma) : Promise.all(arg as Promise<unknown>[]),
  );

  return { tables, rows: (model, where) => tables[model].filter((r) => matches(r, where)) };
}
