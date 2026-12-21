/**
 * Zenoti connector (built to docs.zenoti.com; not yet run against a live account).
 *
 * The clinic creates a backend app in Zenoti (Configuration > Integrations >
 * Apps > Add), generates an API key and pastes it on the card. We check the
 * key by listing centers, the clinic picks its center, and syncs page through
 * that center's guests.
 *
 *  - Base URL https://api.zenoti.com/v1 (US).
 *  - Auth header `Authorization: apikey <key>`.
 *  - GET /v1/centers → { centers: [{ id, code, name, display_name }] }.
 *  - GET /v1/guests?center_id&page&size[&last_updated] → { guests: [...] },
 *    at most 100 per page; we page until a short page.
 *  - 60 calls a minute per Zenoti account (shared with the clinic's other
 *    apps), so calls are spaced and a 429 is retried once after Retry-After.
 */
import type { LeadRecord } from "../call-center/import";
import { arr, http, obj, requestJson, retryAfterMs, str } from "./http";
import {
  CrmError,
  decodeCursor,
  encodeCursor,
  type BookingConfig,
  type BookingField,
  type ConnectOutcome,
  type CrmAdapter,
  type CrmBookingRequest,
  type CrmAppointmentRecord,
  type CrmBookingResult,
  type CrmNoteRecord,
  type CrmPersonRef,
  type Credentials,
  type FetchOptions,
  type FetchResult,
} from "./types";

export const ZENOTI_BASE = "https://api.zenoti.com/v1";
export const ZENOTI_PAGE_SIZE = 100;
/** Gap between calls in one sync batch (60 calls/minute account limit). */
export const ZENOTI_CALL_GAP_MS = 1100;

type Center = { id: string; name: string };

function auth(apiKey: string): HeadersInit {
  return { Authorization: `apikey ${apiKey}`, Accept: "application/json" };
}

async function get(apiKey: string, path: string, query: Record<string, string>): Promise<Record<string, unknown>> {
  return call(apiKey, "GET", path, query);
}

async function call(
  apiKey: string,
  method: "GET" | "POST",
  path: string,
  query: Record<string, string>,
  payload?: unknown,
): Promise<Record<string, unknown>> {
  const url = new URL(`${ZENOTI_BASE}${path}`);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  const init: RequestInit =
    method === "GET"
      ? { method, headers: auth(apiKey) }
      : { method, headers: { ...auth(apiKey), "Content-Type": "application/json" } as HeadersInit, body: JSON.stringify(payload ?? {}) };
  let res = await requestJson("Zenoti", url.toString(), init);
  if (res.status === 429) {
    await http.sleep(retryAfterMs(res.headers));
    res = await requestJson("Zenoti", url.toString(), init);
  }
  if (res.status === 401 || res.status === 403) {
    throw new CrmError(
      "Zenoti didn't accept this API key. Check you copied all of it, and that the app can read guests and centers.",
      "auth",
    );
  }
  if (res.status === 429) throw new CrmError("Zenoti is busy right now. Try again in a minute.", "rate");
  if (res.status === 404) throw new CrmError("Zenoti couldn't find that record.", "not_found");
  if (res.status >= 400) throw new CrmError(`Zenoti returned an error (${res.status}). Try again later.`, "upstream");
  // A list endpoint answers with a bare array (GET /v1/appointments).
  if (Array.isArray(res.body)) return { items: res.body };
  const body = obj(res.body);
  // Zenoti reports failures in an `error` key (null on success).
  if (body.error) throw new CrmError("Zenoti returned an error. Try again later.", "upstream");
  return body;
}

export async function listCenters(apiKey: string): Promise<Center[]> {
  const body = await get(apiKey, "/centers", { page: "1", size: String(ZENOTI_PAGE_SIZE) });
  const out: Center[] = [];
  for (const c of arr(body.centers)) {
    const o = obj(c);
    const id = str(o.id);
    if (!id) continue;
    out.push({ id, name: str(o.display_name) || str(o.name) || str(o.code) || "Center" });
  }
  return out;
}

function cleanKey(v: string | undefined): string {
  const key = (v ?? "").trim();
  if (!key || key.length > 500 || /\s/.test(key)) {
    throw new CrmError("Paste the API key from Zenoti (Configuration > Integrations > Apps).", "input");
  }
  return key;
}

function connected(apiKey: string, center: Center): ConnectOutcome {
  return { status: "connected", credentials: { apiKey, centerId: center.id }, accountLabel: center.name, externalId: center.id };
}

async function connect(input: Record<string, string>, pending: Credentials | null): Promise<ConnectOutcome> {
  // Second step: the center was picked.
  if (input.centerId) {
    if (!pending?.apiKey) throw new CrmError("Start again and paste the API key.", "input");
    const centers = await listCenters(pending.apiKey);
    const center = centers.find((c) => c.id === input.centerId);
    if (!center) throw new CrmError("Pick one of the centers in the list.", "input");
    return connected(pending.apiKey, center);
  }
  const apiKey = input.action === "resume" && pending?.apiKey ? pending.apiKey : cleanKey(input.apiKey);
  const centers = await listCenters(apiKey);
  if (!centers.length) throw new CrmError("This Zenoti key can't see any centers.", "input");
  if (centers.length === 1) return connected(apiKey, centers[0]);
  return {
    status: "pending",
    credentials: { apiKey },
    accountLabel: null,
    externalId: null,
    step: {
      kind: "choose",
      field: "centerId",
      label: "Which center are these leads for?",
      options: centers.map((c) => ({ value: c.id, label: c.name })),
    },
  };
}

function guestRecord(g: unknown): LeadRecord {
  const o = obj(g);
  const p = obj(o.personal_info);
  const phone = (v: unknown) => str(obj(v).number) ?? str(obj(v).display_number);
  return {
    externalId: str(o.id) ?? str(o.code),
    firstName: str(p.first_name),
    lastName: str(p.last_name),
    email: str(p.email),
    phones: [phone(p.mobile_phone), phone(p.home_phone), phone(p.work_phone)],
    source: str(obj(obj(o.referral).referral_source).name),
  };
}

function day(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function fetchLeads(creds: Credentials, opts: FetchOptions): Promise<FetchResult> {
  const { apiKey, centerId } = creds;
  if (!apiKey || !centerId) throw new CrmError("Connect Zenoti again.", "auth");
  const cur = decodeCursor(opts.cursor);
  const startPage = typeof cur?.p === "number" && cur.p >= 1 && cur.p <= 100_000 ? Math.floor(cur.p) : 1;
  const since =
    typeof cur?.s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cur.s) ? cur.s : cur ? null : opts.since ? day(opts.since) : null;
  const pages = Math.max(1, Math.ceil(opts.limit / ZENOTI_PAGE_SIZE));

  const records: LeadRecord[] = [];
  let page = startPage;
  let more = true;
  for (let i = 0; i < pages && more; i++) {
    if (i > 0) await http.sleep(ZENOTI_CALL_GAP_MS);
    const query: Record<string, string> = { center_id: centerId, page: String(page), size: String(ZENOTI_PAGE_SIZE) };
    if (since) query.last_updated = since;
    const body = await get(apiKey, "/guests", query);
    const guests = arr(body.guests);
    for (const g of guests) records.push(guestRecord(g));
    more = guests.length >= ZENOTI_PAGE_SIZE;
    page++;
  }
  return {
    records,
    startIndex: (startPage - 1) * ZENOTI_PAGE_SIZE,
    nextCursor: more ? encodeCursor({ p: page, s: since }) : null,
  };
}

// ── Bookings and notes (RevOS 2.0; built to docs.zenoti.com, not yet run live) ──
//
// Booking follows Zenoti's service booking flow, one call at a time:
//   1. POST /v1/bookings              { center_id, date, guests: [{ id, items: [{ item: { id }, therapist }] }] } → { id }
//   2. GET  /v1/bookings/{id}/slots   → { slots: [{ Time, Available }] }
//   3. POST /v1/bookings/{id}/slots/reserve  { slot_time }           → { is_reserved }
//   4. POST /v1/bookings/{id}/slots/confirm  { notes, group_name }   → { is_confirmed, invoice }
// The guest is the lead's Zenoti id when it came from Zenoti, else found by
// phone (GET /v1/guests/search), else created (POST /v1/guests).
// Notes: GET /v1/guests/{guest_id}/notes → { notes: [...] }.

/** Zenoti's id for the United States in phone numbers. */
export const ZENOTI_US_COUNTRY_CODE = 225;

function digits(v: unknown): string {
  return (str(v) ?? "").replace(/\D/g, "");
}

/** Every phone number Zenoti has for a guest, digits only. */
function guestPhones(g: Record<string, unknown>): string[] {
  const p = obj(g.personal_info);
  return [p.mobile_phone, p.home_phone, p.work_phone].map((v) => digits(obj(v).number) || digits(obj(v).display_number)).filter(Boolean);
}

/**
 * The guest's Zenoti id: the one the lead came with, or the one guest whose
 * phone is this patient's. Never a search result whose phone doesn't match,
 * and never by email alone (families share emails). Null when not found.
 */
async function findGuest(apiKey: string, centerId: string, person: CrmPersonRef): Promise<string | null> {
  if (person.externalId) return person.externalId;
  if (!person.phone) return null;
  await http.sleep(ZENOTI_CALL_GAP_MS);
  const body = await get(apiKey, "/guests/search", { center_id: centerId, phone: person.phone });
  const matches = arr(body.guests)
    .map(obj)
    .filter((g) => guestPhones(g).some((p) => p.endsWith(person.phone!)));
  const ids = Array.from(new Set(matches.map((g) => str(g.id)).filter((x): x is string => !!x)));
  if (ids.length > 1) throw new CrmError("More than one guest in Zenoti has this phone number. Do this one in Zenoti by hand.", "input");
  return ids[0] ?? null;
}

async function createGuest(apiKey: string, centerId: string, req: CrmBookingRequest): Promise<string> {
  await http.sleep(ZENOTI_CALL_GAP_MS);
  const body = await call(apiKey, "POST", "/guests", {}, {
    center_id: centerId,
    personal_info: {
      first_name: req.firstName ?? "Guest",
      last_name: req.lastName ?? "",
      email: req.email ?? undefined,
      mobile_phone: { country_code: ZENOTI_US_COUNTRY_CODE, number: req.phone },
    },
  });
  const id = str(body.id) ?? str(obj(body.guest).id);
  if (!id) throw new CrmError("Zenoti didn't create the guest. Book it there by hand.", "upstream");
  return id;
}

/** "2026-12-16T10:00" ↔ Zenoti's "2026-12-16T10:00:00". */
function sameMinute(zenotiTime: string | null, local: string): boolean {
  return !!zenotiTime && zenotiTime.slice(0, 16) === local.slice(0, 16);
}

async function bookAppointment(creds: Credentials, config: BookingConfig, req: CrmBookingRequest): Promise<CrmBookingResult> {
  const { apiKey, centerId } = creds;
  if (!apiKey || !centerId) throw new CrmError("Connect Zenoti again.", "auth");
  const serviceId = config.serviceId?.trim();
  if (!serviceId) throw new CrmError("Pick the consult service in the booking settings first.", "input");
  const guestId = (await findGuest(apiKey, centerId, req)) ?? (await createGuest(apiKey, centerId, req));
  const therapistId = config.therapistId?.trim();

  await http.sleep(ZENOTI_CALL_GAP_MS);
  const booking = await call(apiKey, "POST", "/bookings", { is_double_booking_enabled: "false" }, {
    center_id: centerId,
    date: req.startLocal.slice(0, 10),
    is_only_catalog_employees: false,
    guests: [{ id: guestId, items: [{ item: { id: serviceId }, ...(therapistId ? { therapist: { id: therapistId } } : {}) }] }],
  });
  const bookingId = str(booking.id);
  if (!bookingId) throw new CrmError("Zenoti didn't start the booking. Book it there by hand.", "upstream");

  await http.sleep(ZENOTI_CALL_GAP_MS);
  const slots = arr((await get(apiKey, `/bookings/${encodeURIComponent(bookingId)}/slots`, {})).slots).map(obj);
  const slot = slots.find((s) => sameMinute(str(s.Time) ?? str(s.time), req.startLocal));
  const available = slot ? (slot.Available ?? slot.available) !== false : false;
  if (!slot || !available) {
    throw new CrmError("That time isn't open in Zenoti. Book it there by hand.", "input");
  }
  const slotTime = str(slot.Time) ?? str(slot.time) ?? `${req.startLocal}:00`;

  await http.sleep(ZENOTI_CALL_GAP_MS);
  const reserved = await call(apiKey, "POST", `/bookings/${encodeURIComponent(bookingId)}/slots/reserve`, {}, { slot_time: slotTime });
  if (reserved.is_reserved === false) throw new CrmError("Zenoti couldn't hold that time. Book it there by hand.", "upstream");

  await http.sleep(ZENOTI_CALL_GAP_MS);
  let confirmed: Record<string, unknown>;
  try {
    confirmed = await call(apiKey, "POST", `/bookings/${encodeURIComponent(bookingId)}/slots/confirm`, {}, {
      notes: req.notes,
      group_name: null,
    });
  } catch (e) {
    // No clear answer to the call that makes the appointment: Zenoti may have it.
    if (e instanceof CrmError && e.kind !== "upstream") throw e;
    throw new CrmError("Zenoti didn't answer when confirming. Check Zenoti before booking it again.", "upstream", true);
  }
  if (confirmed.is_confirmed === false) throw new CrmError("Zenoti didn't confirm the booking. Book it there by hand.", "upstream");
  const invoice = obj(confirmed.invoice);
  const item = obj(arr(invoice.invoice_items)[0]);
  const externalId = str(item.appointment_id) ?? str(obj(item.appointment).id) ?? str(invoice.id) ?? bookingId;
  return { externalId };
}

/** An appointment the guest already has at that time (GET /v1/guests/{id}/appointments), or null. */
async function findAppointment(creds: Credentials, _config: BookingConfig, req: CrmBookingRequest): Promise<string | null> {
  const { apiKey, centerId } = creds;
  if (!apiKey || !centerId) throw new CrmError("Connect Zenoti again.", "auth");
  const guestId = await findGuest(apiKey, centerId, req);
  if (!guestId) return null;
  const day = req.startLocal.slice(0, 10);
  await http.sleep(ZENOTI_CALL_GAP_MS);
  const body = await get(apiKey, `/guests/${encodeURIComponent(guestId)}/appointments`, { start_date: day, end_date: day });
  for (const raw of arr(body.appointments)) {
    const a = obj(raw);
    if (/cancel|deleted|no.?show/i.test(str(a.status) ?? "")) continue;
    // Times in the center's own zone (what was booked): the appointment's or
    // its services'. Only when none is given, the plain start times (which
    // may be UTC, so they're the fallback, not a first try).
    const services = arr(a.appointment_services).map(obj);
    const inCenter = [str(a.start_time_in_center), ...services.map((s) => str(s.start_time_in_center))].filter((t): t is string => !!t);
    const times = inCenter.length
      ? inCenter
      : [...services.map((s) => str(s.start_time)), str(a.start_time), str(a.appointment_start_time)].filter((t): t is string => !!t);
    if (times.some((t) => sameMinute(t, req.startLocal))) {
      return str(a.appointment_id) ?? str(obj(services[0]).appointment_id) ?? str(a.id) ?? str(a.appointment_group_id) ?? "found";
    }
  }
  return null;
}

async function bookingFields(creds: Credentials): Promise<BookingField[]> {
  const { apiKey, centerId } = creds;
  if (!apiKey || !centerId) throw new CrmError("Connect Zenoti again.", "auth");
  const body = await get(apiKey, `/centers/${encodeURIComponent(centerId)}/services`, { page: "1", size: String(ZENOTI_PAGE_SIZE) });
  const options = arr(body.services)
    .map(obj)
    .map((s) => ({ value: str(s.id) ?? "", label: str(s.name) ?? str(s.code) ?? "Service" }))
    .filter((o) => o.value);
  return [
    { name: "serviceId", label: "Consult service", required: true, options, help: "The Zenoti service the call center books consults as." },
    {
      name: "therapistId",
      label: "Provider id (optional)",
      required: false,
      options: null,
      help: "Leave empty to let Zenoti pick. In Zenoti: Employees, open the provider, copy the id from the address bar.",
    },
  ];
}

function noteRecord(n: unknown): CrmNoteRecord | null {
  const o = obj(n);
  const body = str(o.note) ?? str(o.notes) ?? str(o.description) ?? str(o.text);
  const id = str(o.id) ?? str(o.note_id);
  const when = str(o.created_date) ?? str(o.created_on) ?? str(o.date) ?? str(o.last_updated_date);
  const notedAt = when ? new Date(when) : null;
  if (!body || !id || !notedAt || Number.isNaN(notedAt.getTime())) return null;
  const by = obj(o.created_by);
  const author =
    str(by.name) ??
    ([str(by.first_name), str(by.last_name)].filter(Boolean).join(" ") || null) ??
    str(obj(o.employee).name);
  return { externalId: id, notedAt, author: author ? author.slice(0, 80) : null, body: body.slice(0, 4000) };
}

async function fetchNotes(creds: Credentials, person: CrmPersonRef, opts: { limit: number }): Promise<CrmNoteRecord[]> {
  const { apiKey, centerId } = creds;
  if (!apiKey || !centerId) throw new CrmError("Connect Zenoti again.", "auth");
  const guestId = await findGuest(apiKey, centerId, person);
  if (!guestId) throw new CrmError("This patient isn't in Zenoti (no guest with this phone or email).", "not_found");
  await http.sleep(ZENOTI_CALL_GAP_MS);
  const body = await get(apiKey, `/guests/${encodeURIComponent(guestId)}/notes`, { page: "1", size: String(Math.min(opts.limit, 100)) });
  return arr(body.notes)
    .map(noteRecord)
    .filter((n): n is CrmNoteRecord => !!n)
    .sort((a, b) => b.notedAt.getTime() - a.notedAt.getTime())
    .slice(0, opts.limit);
}

// ── Appointments into RevOS (two-way; built to docs.zenoti.com, not yet run live) ──
//
// GET /v1/appointments?center_id&start_date&end_date[&include_no_show_cancel]
//  - end_date is exclusive and the span is at most 7 days, so we ask a week at a time;
//  - the answer is an array of appointments (plus block-out times, which have
//    no guest and are skipped): appointment_id, start_time (center local, no
//    offset), guest { id, first_name, last_name, email, mobile { display_number } },
//    service { id, name }.
//  - Zenoti doesn't document its status numbers. So each week is read twice:
//    with include_no_show_cancel=false (what's still on the books) and true
//    (everything). One only in the second was cancelled, or a no-show once
//    its time has passed.

/** Most days one appointments call covers (Zenoti's limit). */
export const ZENOTI_APPT_SPAN_DAYS = 7;

function addDay(d: string, n: number): string {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function zenotiAppointment(raw: unknown): (CrmAppointmentRecord & { _start: string }) | null {
  const a = obj(raw);
  const id = str(a.appointment_id) ?? str(a.id);
  const guest = obj(a.guest);
  // The center's own time (the docs' start_time is center local; some answers also carry start_time_in_center).
  const start = str(a.start_time_in_center) ?? str(a.start_time);
  if (!id || !start || !str(guest.id)) return null;
  const service = obj(a.service);
  const mobile = obj(guest.mobile);
  return {
    externalId: id,
    _start: start,
    startLocal: start.slice(0, 16),
    status: "booked",
    serviceId: str(service.id),
    serviceName: str(service.name) ?? str(a.service_name),
    person: {
      externalId: str(guest.id),
      firstName: str(guest.first_name),
      lastName: str(guest.last_name),
      email: str(guest.email),
      phone: str(mobile.display_number) ?? str(mobile.number) ?? str(guest.mobile_phone),
      phones: [str(mobile.display_number), str(mobile.number), str(guest.mobile_phone)],
    },
  };
}

async function fetchAppointments(creds: Credentials, opts: { fromDay: string; toDay: string; nowLocal: string }): Promise<CrmAppointmentRecord[]> {
  const { apiKey, centerId } = creds;
  if (!apiKey || !centerId) throw new CrmError("Connect Zenoti again.", "auth");
  const out = new Map<string, CrmAppointmentRecord>();
  let first = true;
  for (let from = opts.fromDay; from < opts.toDay; from = addDay(from, ZENOTI_APPT_SPAN_DAYS)) {
    const end = addDay(from, ZENOTI_APPT_SPAN_DAYS) < opts.toDay ? addDay(from, ZENOTI_APPT_SPAN_DAYS) : opts.toDay;
    // Everything first, then what's still on the books: one booked between the
    // two reads is in the second only, never taken for a cancel.
    const everything = new Map<string, CrmAppointmentRecord & { _start: string }>();
    for (const all of [true, false]) {
      if (!first) await http.sleep(ZENOTI_CALL_GAP_MS);
      first = false;
      const body = await get(apiKey, "/appointments", { center_id: centerId, start_date: from, end_date: end, include_no_show_cancel: String(all) });
      const seen = new Set<string>();
      for (const raw of arr(body.items ?? body.appointments)) {
        const rec = zenotiAppointment(raw);
        if (!rec) continue;
        if (all) {
          everything.set(rec.externalId, rec);
          continue;
        }
        seen.add(rec.externalId);
        const { _start: _s, ...appt } = rec;
        out.set(appt.externalId, appt);
      }
      if (!all) {
        for (const [id, rec] of everything) {
          if (seen.has(id)) continue;
          const { _start, ...appt } = rec;
          // Gone from the books: a no-show once its time (clinic time) has passed, else cancelled.
          out.set(id, { ...appt, status: _start.slice(0, 16) < opts.nowLocal ? "no_show" : "cancelled" });
        }
      }
    }
  }
  return [...out.values()];
}

export const zenoti: CrmAdapter = {
  provider: "zenoti",
  label: "Zenoti",
  unavailableReason: () => null,
  connectFields: [
    {
      name: "apiKey",
      label: "API key",
      type: "password",
      placeholder: "Paste your Zenoti API key",
    },
  ],
  connect,
  fetchLeads,
  bookAppointment,
  findAppointment,
  bookingFields,
  fetchNotes,
  fetchAppointments,
};
