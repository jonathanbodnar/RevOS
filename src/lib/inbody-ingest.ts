import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { normalizePhone } from "./phone";
import { encryptField, decryptField, isDecryptFailure } from "./encryption";
import {
  EMPTY_METRICS,
  fetchInBodyResults,
  formatTestDatetimes,
  hasAnyMetric,
  inbodyAccount,
  inbodyCanFetch,
  inbodyGetDateTimes,
  inbodyGetTodayMeasurements,
  mergeMetrics,
  normalizeInBodyResult,
  parseTestDatetimes,
  visceralFieldNames,
  type InBodyMetrics,
} from "./inbody";

export type InBodyWebhookPayload = {
  EquipSerial?: string;
  TelHP?: string;
  UserID?: string;
  TestDatetimes?: string;
  Account?: string;
  Equip?: string;
  Type?: string;
  IsTempData?: string | boolean;
  [key: string]: unknown;
};

/**
 * Find the RevOS customer(s) whose phone matches the given normalized (last-10)
 * number. Normalization is done in-DB so we match regardless of stored format.
 */
async function findCustomersByPhone(
  phoneNormalized: string,
): Promise<{ id: string; clinicId: string }[]> {
  // Auto-link only a complete US national number. A short extension or other
  // partial value must never be enough to attach medical data to a customer.
  if (phoneNormalized.length !== 10) return [];
  return prisma.$queryRaw<{ id: string; clinicId: string }[]>(Prisma.sql`
    SELECT id, "clinicId"
    FROM "Customer"
    WHERE "clinicId" IS NOT NULL
      AND right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = ${phoneNormalized}
    LIMIT 5
  `);
}

/**
 * The clinic a physical InBody unit lives at, registering the serial the first
 * time it's seen so a new machine shows up needing assignment rather than
 * silently producing unattributable scans. Returns null until a super admin
 * assigns it.
 */
async function clinicIdForDevice(serial: string): Promise<string | null> {
  const device = await prisma.inBodyDevice.upsert({
    where: { serial },
    create: { serial, lastSeenAt: new Date() },
    update: { lastSeenAt: new Date() },
    select: { clinicId: true },
  });
  return device.clinicId;
}

// Reject physiologically-impossible values (negative, zero, or absurd) rather
// than storing garbage that would skew charts and KPIs. Out-of-range → null.
function inRange(v: number | null, min: number, max: number): number | null {
  return v != null && Number.isFinite(v) && v >= min && v <= max ? v : null;
}
const KG = (v: number | null) => inRange(v, 0.1, 500);
// Body-fat % is a true 0–100 proportion.
const PCT = (v: number | null) => inRange(v, 0, 100);
// Segmental-lean is "percent of ideal" — muscular patients routinely exceed
// 100% (110–130% is normal), so use a generous upper bound and only reject
// clearly-impossible values.
const PSLM = (v: number | null) => inRange(v, 0, 500);

export function metricColumns(m: InBodyMetrics) {
  return {
    weightKg: KG(m.weightKg),
    totalBodyWaterKg: KG(m.totalBodyWaterKg),
    dryLeanMassKg: KG(m.dryLeanMassKg),
    skeletalMuscleMassKg: KG(m.skeletalMuscleMassKg),
    bodyFatMassKg: KG(m.bodyFatMassKg),
    bmi: inRange(m.bmi, 5, 100),
    percentBodyFat: PCT(m.percentBodyFat),
    segLeanRightArmKg: KG(m.segLeanRightArmKg),
    segLeanLeftArmKg: KG(m.segLeanLeftArmKg),
    segLeanTrunkKg: KG(m.segLeanTrunkKg),
    segLeanRightLegKg: KG(m.segLeanRightLegKg),
    segLeanLeftLegKg: KG(m.segLeanLeftLegKg),
    segLeanRightArmPct: PSLM(m.segLeanRightArmPct),
    segLeanLeftArmPct: PSLM(m.segLeanLeftArmPct),
    segLeanTrunkPct: PSLM(m.segLeanTrunkPct),
    segLeanRightLegPct: PSLM(m.segLeanRightLegPct),
    segLeanLeftLegPct: PSLM(m.segLeanLeftLegPct),
    // InBody prints 1–20; leave room for other scales, reject nonsense.
    visceralFatLevel: inRange(m.visceralFatLevel, 0, 100),
  };
}

/**
 * Ingest a LookinBody webhook notification: dedupe, auto-pair to a customer by
 * phone, fetch the full result set from the InBody API, and upsert an
 * InBodyTest row. Idempotent on the dedupe key so repeated deliveries are safe.
 */
export async function ingestInBodyNotification(payload: InBodyWebhookPayload) {
  const account = payload.Account?.toString().trim() || null;
  const equipSerial = payload.EquipSerial?.toString().trim() || null;
  const equip = payload.Equip?.toString().trim() || null;
  const deviceType = payload.Type?.toString().trim() || null;
  const inbodyUserId = payload.UserID?.toString().trim() || null;
  const rawPhone = payload.TelHP?.toString().trim() || null;
  const phoneNormalized = normalizePhone(rawPhone);
  const rawDatetimes = payload.TestDatetimes?.toString().trim() || "";
  const testedAt = parseTestDatetimes(rawDatetimes);
  const isTempData =
    payload.IsTempData === true ||
    String(payload.IsTempData ?? "").toLowerCase() === "true";

  const dedupeKey = [account ?? "", equipSerial ?? "", inbodyUserId ?? "", rawDatetimes].join(":");
  const existing = await prisma.inBodyTest.findUnique({ where: { dedupeKey } });

  // ── Auto-pair by phone ──
  let customerId: string | null = null;
  let clinicId: string | null = null;
  let matchStatus = "unmatched";
  if (phoneNormalized) {
    const matches = await findCustomersByPhone(phoneNormalized);
    if (matches.length === 1) {
      customerId = matches[0].id;
      clinicId = matches[0].clinicId;
      matchStatus = "auto";
    } else if (matches.length > 1) {
      matchStatus = "ambiguous";
    }
  }

  // ── Attribute by device when there's no patient to attribute through ──
  // A unit sits at one clinic, so its serial says where the scan happened even
  // when the person never became a patient. Without this an unpaired scan is a
  // location-less orphan and staff can't tell whose walk-in it was.
  if (!clinicId && equipSerial) {
    clinicId = await clinicIdForDevice(equipSerial);
  }

  // ── Fetch the full result set (skipped gracefully if unconfigured) ──
  let metrics: InBodyMetrics = { ...EMPTY_METRICS };
  let rawJson: string | null = null;
  let fetchError: string | null = null;
  let resultStatus = "pending";

  // Defensive: some locations may POST full metrics in the webhook itself.
  const webhookMetrics = normalizeInBodyResult(payload);

  if (inbodyCanFetch(account) && rawDatetimes && (rawPhone || inbodyUserId)) {
    const fetched = await fetchInBodyResults({
      phone: rawPhone,
      userId: inbodyUserId,
      datetimes: rawDatetimes,
      account,
    });
    if (fetched.error) {
      fetchError = fetched.error;
      metrics = hasAnyMetric(webhookMetrics) ? webhookMetrics : { ...EMPTY_METRICS };
      resultStatus = hasAnyMetric(metrics)
        ? "fetched"
        : isPermanentlyUnavailable(fetched.error)
          ? "matched_no_data"
          : "error";
      if (fetched.raw != null) rawJson = safeStringify(fetched.raw);
    } else {
      metrics = hasAnyMetric(fetched.metrics) ? fetched.metrics : webhookMetrics;
      rawJson = fetched.raw != null ? safeStringify(fetched.raw) : null;
      resultStatus = hasAnyMetric(metrics) ? "fetched" : "matched_no_data";
    }
  } else if (!inbodyCanFetch(account)) {
    metrics = webhookMetrics;
    fetchError = "INBODY_API_KEY and INBODY_ACCOUNT must both be configured; stored notification only.";
    resultStatus = hasAnyMetric(metrics) ? "fetched" : "pending";
  } else {
    metrics = webhookMetrics;
    fetchError = "Missing phone/UserID or test datetimes; cannot fetch InBody result.";
    resultStatus = hasAnyMetric(metrics) ? "fetched" : "pending";
  }

  const webhookJson = safeStringify(payload);

  const newMetricsAvailable = hasAnyMetric(metrics);
  const existingMetricsAvailable = existing ? hasStoredMetric(existing) : false;
  const preservedResultStatus =
    existingMetricsAvailable && !newMetricsAvailable ? "fetched" : resultStatus;
  const preserveManualMapping = existing?.matchStatus === "manual";

  const test = await prisma.inBodyTest.upsert({
    where: { dedupeKey },
    create: {
      dedupeKey,
      account,
      equipSerial,
      equip,
      deviceType,
      inbodyUserId,
      phone: rawPhone,
      phoneNormalized,
      testedAt,
      isTempData,
      clinicId,
      customerId,
      matchStatus,
      resultStatus,
      fetchError,
      // Raw payloads contain PHI (phone) — encrypt at rest.
      rawJson: encryptField(rawJson),
      webhookJson: encryptField(webhookJson),
      ...metricColumns(metrics),
    },
    update: {
      // Re-delivery: refresh metrics/pairing but don't clobber a manual mapping.
      account,
      equipSerial,
      equip,
      deviceType,
      inbodyUserId,
      phone: rawPhone,
      phoneNormalized,
      testedAt,
      isTempData,
      resultStatus: preservedResultStatus,
      fetchError,
      ...(rawJson ? { rawJson: encryptField(rawJson) } : {}),
      webhookJson: encryptField(webhookJson),
      ...(newMetricsAvailable ? metricColumns(metrics) : {}),
      ...(!preserveManualMapping && phoneNormalized
        ? { customerId, clinicId, matchStatus }
        : {}),
    },
  });

  return test;
}

/** Re-run auto-pairing + data fetch for an existing test (admin action). */
export async function refetchInBodyTest(testId: string) {
  const test = await prisma.inBodyTest.findUnique({ where: { id: testId } });
  if (!test) return null;

  // Re-attempt auto-pair only if still unmatched (never override a manual map).
  let customerId = test.customerId;
  let clinicId = test.clinicId;
  let matchStatus = test.matchStatus;
  if (!customerId && test.phoneNormalized) {
    const matches = await findCustomersByPhone(test.phoneNormalized);
    if (matches.length === 1) {
      customerId = matches[0].id;
      clinicId = matches[0].clinicId;
      matchStatus = "auto";
    } else if (matches.length > 1) {
      matchStatus = "ambiguous";
    }
  }

  let metrics: InBodyMetrics = { ...EMPTY_METRICS };
  // Decrypt the stored blob so downstream logic works on plaintext; it's
  // re-encrypted at the write below.
  // If the stored blob can't be decrypted, treat it as absent rather than
  // carrying the placeholder into the re-encrypt below — that would overwrite
  // recoverable ciphertext with the literal "[unable to decrypt]". A fresh
  // fetch may replace it; otherwise `preserveRawJson` keeps the original.
  const rawJsonUnreadable = isDecryptFailure(decryptField(test.rawJson));
  let rawJson = rawJsonUnreadable ? null : decryptField(test.rawJson);
  let fetchError: string | null = null;
  let resultStatus = test.resultStatus;

  const datetimes = originalTestDatetimes(test);
  const storedMetricsAvailable = hasStoredMetric(test);

  if (!inbodyCanFetch(test.account)) {
    fetchError = "INBODY_API_KEY and INBODY_ACCOUNT must both be configured.";
  } else if (!datetimes || (!test.phone && !test.inbodyUserId)) {
    fetchError = "Missing phone/UserID or test datetimes; cannot fetch InBody result.";
  } else {
    const fetched = await fetchInBodyResults({
      phone: test.phone,
      userId: test.inbodyUserId,
      datetimes,
      account: test.account,
    });
    if (fetched.error) {
      fetchError = fetched.error;
      // A 400 "No matching data" is InBody's definitive answer that it holds
      // no record for this phone + datetime — old scans purged on their side,
      // or a device whose data never reached this account. Retrying can never
      // succeed, so park it as matched_no_data instead of leaving it as an
      // error that every future backfill re-attempts and every screen shows
      // as a failure.
      resultStatus = storedMetricsAvailable
        ? "fetched"
        : isPermanentlyUnavailable(fetched.error)
          ? "matched_no_data"
          : "error";
    } else {
      metrics = fetched.metrics;
      rawJson = fetched.raw != null ? safeStringify(fetched.raw) : rawJson;
      resultStatus =
        hasAnyMetric(metrics) || storedMetricsAvailable ? "fetched" : "matched_no_data";
    }
  }

  return prisma.inBodyTest.update({
    where: { id: testId },
    data: {
      customerId,
      clinicId,
      matchStatus,
      resultStatus,
      fetchError,
      // Don't clobber an unreadable-but-intact blob with null/placeholder;
      // only write when we actually have plaintext to store.
      ...(rawJsonUnreadable && rawJson == null
        ? {}
        : { rawJson: encryptField(rawJson) }),
      ...(hasAnyMetric(metrics) ? metricColumns(metrics) : {}),
    },
  });
}

/**
 * Pull every InBody test recorded on a given date (default: today, UTC)
 * directly from the InBody Web API — a manual "sync now" path independent of
 * webhook delivery, e.g. for backfilling existing live data. Returns a
 * summary of how many records were found/ingested/errored.
 */
export async function syncInBodyMeasurementsForDate(
  date?: string,
): Promise<{ found: number; ingested: number; errors: string[] }> {
  const targetDate = date || new Date().toISOString().slice(0, 10);
  const { records, error } = await inbodyGetTodayMeasurements(targetDate);
  if (error) return { found: 0, ingested: 0, errors: [error] };

  const errors: string[] = [];
  let ingested = 0;
  for (const rec of records) {
    if (!rec.DateTimes) continue;
    try {
      await ingestInBodyNotification({
        Account: inbodyAccount() || undefined,
        UserID: rec.UserID,
        TelHP: rec.UserToken,
        TestDatetimes: rec.DateTimes,
      });
      ingested++;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { found: records.length, ingested, errors };
}

/**
 * Re-run phone auto-pairing for tests that arrived BEFORE their customer
 * existed in RevOS.
 *
 * Auto-pairing otherwise runs exactly once, inline in the webhook ingest. The
 * clinic scans a patient at check-in and creates the RevOS record ~an hour
 * later at checkout, so the pairing lookup correctly finds nothing and the test
 * is stranded as "unmatched" forever. This closes that gap.
 *
 * Makes NO InBody API calls, so it works while the data API is failing.
 * Only ever fills in rows that are still unpaired — a manual mapping, or a
 * dismissal, is never overwritten.
 */
export async function rematchInBodyTestsForCustomer(
  customerId: string,
): Promise<number> {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, clinicId: true, phone: true },
  });
  if (!customer?.clinicId) return 0;
  const phoneNormalized = normalizePhone(customer.phone);
  if (!phoneNormalized || phoneNormalized.length !== 10) return 0;

  // Re-use the one-match rule: a second customer on the same number must stay
  // ambiguous rather than silently attach medical data to the wrong patient.
  const matches = await findCustomersByPhone(phoneNormalized);
  if (matches.length !== 1 || matches[0].id !== customerId) return 0;

  const { count } = await prisma.inBodyTest.updateMany({
    where: {
      phoneNormalized,
      customerId: null,
      dismissedAt: null,
      matchStatus: { in: ["unmatched", "ambiguous"] },
    },
    data: { customerId, clinicId: customer.clinicId, matchStatus: "auto" },
  });

  // Now that we know who this is, pull anything LookinBody has for them that
  // never arrived by webhook, and fill in any scan still missing its metrics.
  await backfillCustomerScansFromInBody(customerId).catch(() => null);
  await refetchMissingScansForCustomer(customerId).catch(() => null);

  return count;
}

/**
 * Fetch metrics for a customer's scans that don't have them yet. Skips the ones
 * InBody has already said it holds no data for, so this never re-burns quota on
 * a lookup that cannot succeed.
 */
export async function refetchMissingScansForCustomer(
  customerId: string,
): Promise<number> {
  if (!inbodyCanFetch()) return 0;
  const pending = await prisma.inBodyTest.findMany({
    where: {
      customerId,
      resultStatus: { notIn: ["fetched", "matched_no_data"] },
    },
    select: { id: true },
    take: 50,
  });
  let fetched = 0;
  for (const t of pending) {
    try {
      const updated = await refetchInBodyTest(t.id);
      if (updated?.resultStatus === "fetched") fetched++;
    } catch {
      // Keep going — one failure shouldn't strand the rest.
    }
  }
  return fetched;
}

/**
 * Pull a customer's whole InBody history straight from LookinBody.
 *
 * Webhooks only tell us about scans taken while the integration was healthy, so
 * a patient can have months of history on the device that RevOS has never seen
 * — asking for their datetimes directly is the only way to find those. Called
 * when a customer is first paired, which is exactly the moment their back
 * history becomes worth having.
 *
 * Cost is one call to list, then two per scan we don't already hold, so an
 * already-synced patient costs a single call.
 */
export async function backfillCustomerScansFromInBody(
  customerId: string,
): Promise<{ found: number; ingested: number; error: string | null }> {
  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, phone: true, clinicId: true },
  });
  const phone = normalizePhone(customer?.phone);
  if (!customer?.clinicId || !phone || phone.length !== 10) {
    return { found: 0, ingested: 0, error: null };
  }
  if (!inbodyCanFetch()) return { found: 0, ingested: 0, error: null };

  const { datetimes, error } = await inbodyGetDateTimes({ phone });
  if (error) return { found: 0, ingested: 0, error };

  // Anything already stored for this phone, so a re-run costs nothing extra.
  const existing = await prisma.inBodyTest.findMany({
    where: { phoneNormalized: phone },
    select: { dedupeKey: true },
  });
  const seen = new Set(
    existing.map((t) => (t.dedupeKey.split(":").at(-1) || "").replace(/\D/g, "")),
  );

  let ingested = 0;
  for (const dt of datetimes) {
    if (seen.has(dt.replace(/\D/g, ""))) continue;
    try {
      await ingestInBodyNotification({
        Account: inbodyAccount() || undefined,
        TelHP: customer.phone ?? phone,
        TestDatetimes: dt,
      });
      ingested++;
    } catch {
      // One bad scan must not abandon the rest of the history.
    }
  }
  return { found: datetimes.length, ingested, error: null };
}

/**
 * Sweep every still-unpaired test and attach the ones whose phone now resolves
 * to exactly one customer. Safety net behind `rematchInBodyTestsForCustomer`,
 * for customers created before that hook existed (and for phone corrections).
 * Makes no InBody API calls.
 */
export async function rematchAllUnmatchedInBodyTests(): Promise<{
  scanned: number;
  matched: number;
  ambiguous: number;
}> {
  const pending = await prisma.inBodyTest.findMany({
    where: { customerId: null, dismissedAt: null, phoneNormalized: { not: null } },
    select: { id: true, phoneNormalized: true },
  });

  let matched = 0;
  let ambiguous = 0;
  // Group by phone so each distinct number costs one lookup, not one per test.
  const byPhone = new Map<string, string[]>();
  for (const t of pending) {
    if (!t.phoneNormalized || t.phoneNormalized.length !== 10) continue;
    const ids = byPhone.get(t.phoneNormalized) ?? [];
    ids.push(t.id);
    byPhone.set(t.phoneNormalized, ids);
  }

  for (const [phoneNormalized, ids] of byPhone) {
    const customers = await findCustomersByPhone(phoneNormalized);
    if (customers.length === 1) {
      const { count } = await prisma.inBodyTest.updateMany({
        where: { id: { in: ids }, customerId: null, dismissedAt: null },
        data: {
          customerId: customers[0].id,
          clinicId: customers[0].clinicId,
          matchStatus: "auto",
        },
      });
      matched += count;
    } else if (customers.length > 1) {
      const { count } = await prisma.inBodyTest.updateMany({
        where: { id: { in: ids }, customerId: null, dismissedAt: null },
        data: { matchStatus: "ambiguous" },
      });
      ambiguous += count;
    }
  }

  return { scanned: pending.length, matched, ambiguous };
}

/**
 * Re-map metrics out of already-stored raw payloads, without calling InBody.
 *
 * When a field-name alias is added to `normalizeInBodyResult`, previously
 * ingested rows keep their old (partial) columns even though the full payload
 * is sitting in `rawJson`. This re-runs normalization over that stored JSON, so
 * historical rows gain the newly-mapped metrics for free — no API quota, and it
 * works while the data API is returning 401.
 */
export async function renormalizeStoredInBodyResults(
  limit = 500,
): Promise<{
  scanned: number;
  updated: number;
  unreadable: number;
  /** Rows that now have a Visceral Fat Level. */
  withVisceralFat: number;
  /** Visceral-looking field names seen in the payloads (names only). */
  visceralFields: string[];
  errors: string[];
}> {
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 500, 2000));
  const tests = await prisma.inBodyTest.findMany({
    where: { rawJson: { not: null } },
    orderBy: [{ testedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true, rawJson: true },
    take: safeLimit,
  });

  let updated = 0;
  let unreadable = 0;
  let withVisceralFat = 0;
  const visceralFields = new Set<string>();
  const errors: string[] = [];

  for (const test of tests) {
    try {
      const plain = decryptField(test.rawJson);
      // Never parse (or re-encrypt) a decryption failure placeholder.
      if (plain == null || isDecryptFailure(plain)) {
        unreadable++;
        continue;
      }
      const parsed = JSON.parse(plain) as { full?: unknown; abbrev?: unknown };
      const merged = mergeMetrics(
        normalizeInBodyResult(parsed?.full ?? parsed),
        normalizeInBodyResult(parsed?.abbrev ?? null),
      );
      for (const name of visceralFieldNames(parsed)) visceralFields.add(name);
      if (!hasAnyMetric(merged)) continue;
      const columns = metricColumns(merged);
      await prisma.inBodyTest.update({
        where: { id: test.id },
        data: { ...columns, resultStatus: "fetched" },
      });
      updated++;
      if (columns.visceralFatLevel !== null) withVisceralFat++;
    } catch (err) {
      errors.push(`${test.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    scanned: tests.length,
    updated,
    unreadable,
    withVisceralFat,
    visceralFields: [...visceralFields].sort(),
    errors,
  };
}

/**
 * True when InBody has told us it holds no record for this lookup, as opposed
 * to a transient failure. Their 400 carries "No matching data" (full endpoint)
 * or "Invalid or missing parameters" (abbreviated endpoint) — both mean the
 * phone + datetime pair does not exist on their side, so no number of retries
 * will produce data.
 */
function isPermanentlyUnavailable(error: string): boolean {
  if (!error.startsWith("InBody 400")) return false;
  return /no matching data|invalid or missing parameters/i.test(error);
}

/** Re-fetch historical tests that still lack stored measurements. */
export async function backfillInBodyTests(
  limit = 200,
): Promise<{
  scanned: number;
  fetched: number;
  mapped: number;
  remaining: number;
  stoppedEarly: boolean;
  errors: string[];
}> {
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || 200, 500));
  // "matched_no_data" is excluded deliberately: InBody has confirmed it holds
  // nothing for those, so re-requesting them only burns the daily call quota.
  const pending = { resultStatus: { notIn: ["fetched", "matched_no_data"] } };
  const tests = await prisma.inBodyTest.findMany({
    where: pending,
    orderBy: [{ testedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true },
    take: safeLimit,
  });

  // Each row costs two InBody calls and roughly a second, so a few hundred
  // rows will outlive the request. Stop while there is still time to report
  // what was done — a run that dies mid-flight looks like a total failure to
  // the caller even though most of its work landed.
  const startedAt = Date.now();
  const TIME_BUDGET_MS = 4 * 60 * 1000;

  let fetched = 0;
  let mapped = 0;
  let processed = 0;
  let stoppedEarly = false;
  const errors: string[] = [];
  for (const test of tests) {
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      stoppedEarly = true;
      break;
    }
    processed++;
    try {
      const updated = await refetchInBodyTest(test.id);
      if (!updated) continue;
      if (updated.resultStatus === "fetched") fetched++;
      if (updated.customerId) mapped++;
      if (updated.fetchError && updated.resultStatus !== "fetched") {
        errors.push(`${test.id}: ${updated.fetchError}`);
      }
    } catch (err) {
      errors.push(`${test.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const remaining = await prisma.inBodyTest.count({ where: pending });
  return { scanned: processed, fetched, mapped, remaining, stoppedEarly, errors };
}

function hasStoredMetric(test: {
  weightKg: number | null;
  totalBodyWaterKg: number | null;
  dryLeanMassKg: number | null;
  skeletalMuscleMassKg: number | null;
  bodyFatMassKg: number | null;
  bmi: number | null;
  percentBodyFat: number | null;
  segLeanRightArmKg: number | null;
  segLeanLeftArmKg: number | null;
  segLeanTrunkKg: number | null;
  segLeanRightLegKg: number | null;
  segLeanLeftLegKg: number | null;
  segLeanRightArmPct: number | null;
  segLeanLeftArmPct: number | null;
  segLeanTrunkPct: number | null;
  segLeanRightLegPct: number | null;
  segLeanLeftLegPct: number | null;
  visceralFatLevel: number | null;
}): boolean {
  return Object.values(metricColumns(test)).some((value) => value !== null);
}

function originalTestDatetimes(test: {
  webhookJson: string | null;
  dedupeKey: string;
  testedAt: Date | null;
}): string | null {
  if (test.webhookJson) {
    try {
      // Stored encrypted; decryptField passes plaintext through unchanged.
      const payload = JSON.parse(
        decryptField(test.webhookJson) ?? "",
      ) as Record<string, unknown>;
      const raw = payload.TestDatetimes;
      if (typeof raw === "string" && raw.trim()) return raw.trim();
    } catch {
      // Fall through to the stable dedupe key / parsed Date fallback.
    }
  }
  const dedupePart = test.dedupeKey.split(":").at(-1) || "";
  if (/^\d{8,14}$/.test(dedupePart)) return dedupePart;
  return test.testedAt ? formatTestDatetimes(test.testedAt) : null;
}

function safeStringify(v: unknown): string | null {
  try {
    return JSON.stringify(v);
  } catch {
    return null;
  }
}
