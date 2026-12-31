/**
 * Fortis API client (https://api.fortis.tech/v1), Premier Wellness's merchant
 * account. Server only: it carries the API user's key.
 *
 * Request shapes follow Fortis's v1 OpenAPI spec and the calls our previous
 * processor made against this same account for years:
 *   - auth headers developer-id / user-id / user-api-key, JSON bodies;
 *   - amounts in integer cents; ids are 24 hex characters (or a UUID);
 *   - a processed transaction answers 2xx and the result is in the body:
 *     status_code (101 sale, 102 auth-only, 111 refund, 201 voided, 301
 *     declined) and reason_code_id (1000 approved, 1001 auth completed, 1200
 *     voided; 15xx/16xx declines). Never decide on `verbiage`;
 *   - 412 means Fortis refused the request itself (a field it doesn't allow,
 *     a missing one; it rejects unknown fields and query params) and
 *     processed nothing; 401 / 403 / 406 are credentials;
 *   - there's no idempotency key: each charge carries our own
 *     transaction_api_id so an unanswered one can be looked up.
 *
 * Never import this from a client component.
 */

const BASE_URL = (process.env.FORTIS_BASE_URL || "https://api.fortis.tech/v1").replace(/\/+$/, "");
const TIMEOUT_MS = 30_000;

export function fortisConfig() {
  return {
    developerId: process.env.FORTIS_DEVELOPER_ID || "",
    userId: process.env.FORTIS_USER_ID || "",
    userApiKey: process.env.FORTIS_USER_API_KEY || "",
    locationId: process.env.FORTIS_LOCATION_ID || "",
    productTransactionId: process.env.FORTIS_PRODUCT_TRANSACTION_ID || "",
  };
}

export function fortisConfigured(): boolean {
  const c = fortisConfig();
  return !!(c.developerId && c.userId && c.userApiKey && c.locationId);
}

export class FortisError extends Error {
  /** HTTP status; 0 when no answer came back (timeout, network). */
  status: number;
  /** Fortis's error body, PII-free (it echoes field names, not values). */
  details?: unknown;
  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export type FortisTransaction = {
  id: string;
  status_code?: number;
  status_id?: number;
  reason_code_id?: number;
  transaction_amount?: number;
  auth_amount?: number;
  verbiage?: string | null;
  payment_method?: string | null;
  token_id?: string | null;
  account_vault_id?: string | null;
  last_four?: string | null;
  created_ts?: number;
  recurring_flag?: string | null;
  transaction_api_id?: string | null;
  type_id?: number | null;
  /** The processor's order number: a chargeback names its sale by it. */
  order_number?: string | null;
};

/** One case on Fortis's chargeback report (GET /v1/reporting/reports/chargebacks). */
export type FortisChargeback = {
  /** One per case: a second chargeback or pre-arbitration on the same sale is a new one. */
  sequence_case?: string | null;
  /** The disputed sale's order_number (the same on every case for that sale). */
  order_number?: string | null;
  last_four_digits?: string | null;
  account_type?: string | null;
  /** Cents. */
  transaction_amount?: number | null;
  reason?: string | null;
  /** OPEN | CLOSED | REVERSED. */
  status?: string | null;
  /** Unix seconds (a day, at UTC midnight). */
  date_received_ts?: number | null;
  transaction_date_ts?: number | null;
  merchant_id?: string | null;
};

export type FortisToken = {
  id: string;
  payment_method?: string | null;
  account_holder_name?: string | null;
  first_six?: string | null;
  last_four?: string | null;
  exp_date?: string | null; // "MMYY"
  account_type?: string | null;
  active?: boolean | number | null;
  location_id?: string | null;
  contact_id?: string | null;
  created_ts?: number | null;
  contact?: { email?: string | null } | null;
};

async function request<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const c = fortisConfig();
  if (!c.developerId || !c.userId || !c.userApiKey) {
    throw new FortisError("Fortis isn't configured on the server.", 503);
  }
  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/${path.replace(/^\/+/, "")}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "developer-id": c.developerId,
        "user-id": c.userId,
        "user-api-key": c.userApiKey,
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    // No answer: for a charge, the card may or may not have been charged.
    console.error(`[fortis] ${method} ${path} → no answer (${Date.now() - startedAt}ms)`);
    throw new FortisError(e instanceof Error && e.name === "TimeoutError" ? "Fortis didn't answer in time." : "Couldn't reach Fortis.", 0);
  }
  const text = await res.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  const elapsed = Date.now() - startedAt;
  if (!res.ok) {
    const j = json as { detail?: unknown; message?: unknown; title?: unknown; errors?: unknown; meta?: { message?: unknown } };
    const msg = String(j.detail || j.message || j.meta?.message || j.title || `Fortis ${res.status}`);
    // Fortis error bodies name fields, never card data; ids and amounts only.
    console.error(`[fortis] ${method} ${path} → ${res.status} (${elapsed}ms): ${msg}`);
    throw new FortisError(msg, res.status, json);
  }
  console.info(`[fortis] ${method} ${path} → ${res.status} (${elapsed}ms)`);
  return json as T;
}

const enc = encodeURIComponent;

/** location_id, plus the card product when one is configured (else the location's default). */
function productAndLocation(): { location_id: string; product_transaction_id?: string } {
  const c = fortisConfig();
  return { location_id: c.locationId, ...(c.productTransactionId ? { product_transaction_id: c.productTransactionId } : {}) };
}

/** Fortis list query: page[...] plus filter_by[i][key|operator|value]. */
function listQuery(page: number, size: number, filters: [string, string, string][]): URLSearchParams {
  const q = new URLSearchParams({ "page[number]": String(page), "page[size]": String(size) });
  filters.forEach(([key, operator, value], i) => {
    q.set(`filter_by[${i}][key]`, key);
    q.set(`filter_by[${i}][operator]`, operator);
    q.set(`filter_by[${i}][value]`, value);
  });
  return q;
}

export const fortis = {
  /**
   * A client token for Fortis Elements that saves the card (no charge):
   * Elements' `done` event then carries the new token (account vault) id.
   * Fortis refuses product_transaction_id on tokenization.
   */
  async tokenizationIntention(): Promise<string> {
    const r = await request<{ data?: { client_token?: string } }>("POST", "elements/transaction/intention", {
      location_id: fortisConfig().locationId,
      action: "tokenization",
    });
    const token = r.data?.client_token;
    if (!token) throw new FortisError("Fortis didn't return a client token.", 502, r);
    return token;
  },

  /** One saved card (token; formerly "account vault"). */
  async getToken(id: string): Promise<FortisToken> {
    return (await request<{ data: FortisToken }>("GET", `tokens/${enc(id)}`)).data;
  },

  /** A page of saved cards in our location, with each card's contact. */
  async listTokens(page: number, size = 200): Promise<{ list: FortisToken[]; more: boolean }> {
    const q = listQuery(page, size, [["location_id", "=", fortisConfig().locationId]]);
    q.set("expand", "contact");
    const r = await request<{ list?: FortisToken[]; data?: FortisToken[]; links?: { next?: string | null }; pagination?: { total_count?: number } }>(
      "GET",
      `tokens?${q}`,
    );
    const list = r.list ?? r.data ?? [];
    const total = r.pagination?.total_count;
    const more = typeof total === "number" ? page * size < total : list.length === size;
    return { list, more };
  },

  async deleteToken(id: string): Promise<void> {
    await request("DELETE", `tokens/${enc(id)}`);
  },

  /** Charge a saved card. Stored-credential flags per the caller (see payments.ts). */
  async saleByToken(body: {
    transaction_amount: number;
    token_id: string;
    description?: string;
    transaction_api_id?: string;
    recurring_flag?: "yes" | "no" | "installment";
    initiation_type?: string;
    installment_counter?: number;
    installment_total?: number;
  }): Promise<FortisTransaction> {
    return (
      await request<{ data: FortisTransaction }>("POST", "transactions/cc/sale/token", {
        ...productAndLocation(),
        ...body,
      })
    ).data;
  },

  /** Hold funds on a saved card without settling. */
  async authOnlyByToken(body: {
    transaction_amount: number;
    token_id: string;
    description?: string;
    transaction_api_id?: string;
  }): Promise<FortisTransaction> {
    return (
      await request<{ data: FortisTransaction }>("POST", "transactions/cc/auth-only/token", {
        ...productAndLocation(),
        ...body,
      })
    ).data;
  },

  async authComplete(id: string, amountCents: number): Promise<FortisTransaction> {
    return (await request<{ data: FortisTransaction }>("PATCH", `transactions/${enc(id)}/auth-complete`, { transaction_amount: amountCents })).data;
  },

  async void(id: string): Promise<FortisTransaction> {
    return (await request<{ data: FortisTransaction }>("PATCH", `transactions/${enc(id)}/void`, {})).data;
  },

  async refund(id: string, amountCents: number): Promise<FortisTransaction> {
    return (await request<{ data: FortisTransaction }>("PATCH", `transactions/${enc(id)}/refund`, { transaction_amount: amountCents })).data;
  },

  /** The transaction we sent with this transaction_api_id, if Fortis made one. */
  async findByApiId(apiId: string): Promise<FortisTransaction | null> {
    const q = listQuery(1, 5, [
      ["location_id", "=", fortisConfig().locationId],
      ["transaction_api_id", "=", apiId],
    ]);
    const r = await request<{ list?: FortisTransaction[] }>("GET", `transactions?${q}`);
    return (r.list ?? []).find((t) => t.transaction_api_id === apiId) ?? null;
  },

  async getTransaction(id: string): Promise<FortisTransaction> {
    return (await request<{ data: FortisTransaction }>("GET", `transactions/${enc(id)}`)).data;
  },

  /** A page of transactions created between fromTs and toTs (unix seconds, inclusive). */
  async listTransactions(opts: { fromTs: number; toTs: number; page: number; size?: number }): Promise<{ list: FortisTransaction[]; more: boolean }> {
    const size = opts.size ?? 500;
    const q = listQuery(opts.page, size, [
      ["location_id", "=", fortisConfig().locationId],
      ["created_ts", ">=", String(opts.fromTs)],
      ["created_ts", "<=", String(opts.toTs)],
    ]);
    q.set("order[0][key]", "created_ts");
    q.set("order[0][operator]", "asc");
    const r = await request<{ list?: FortisTransaction[]; data?: FortisTransaction[]; pagination?: { total_count?: number } }>("GET", `transactions?${q}`);
    const list = r.list ?? r.data ?? [];
    const total = r.pagination?.total_count;
    return { list, more: typeof total === "number" ? opts.page * size < total : list.length === size };
  },

  /** A page of the chargeback report: every case on our location, newest received first. */
  async listChargebacks(page: number, size = 100): Promise<{ list: FortisChargeback[]; more: boolean }> {
    const q = listQuery(page, size, [["location_id", "=", fortisConfig().locationId]]);
    q.set("order[0][key]", "date_received_ts");
    q.set("order[0][operator]", "desc");
    const r = await request<{ list?: FortisChargeback[]; pagination?: { total_count?: number } }>("GET", `reporting/reports/chargebacks?${q}`);
    const list = r.list ?? [];
    const total = r.pagination?.total_count;
    return { list, more: typeof total === "number" ? page * size < total : list.length === size };
  },

  /** Our transactions with these order numbers (at most 50 per call). */
  async findByOrderNumbers(orderNumbers: string[]): Promise<FortisTransaction[]> {
    if (!orderNumbers.length) return [];
    // Every page, in a fixed order (a sale's refunds and voids can share its
    // order number); a transaction a page boundary repeats is kept once.
    const out = new Map<string, FortisTransaction>();
    for (let page = 1; page <= 10; page++) {
      const q = listQuery(page, 100, [
        ["location_id", "=", fortisConfig().locationId],
        ["order_number", "IN", orderNumbers.slice(0, 50).join(",")],
      ]);
      q.set("order[0][key]", "created_ts");
      q.set("order[0][operator]", "asc");
      const r = await request<{ list?: FortisTransaction[]; data?: FortisTransaction[] }>("GET", `transactions?${q}`);
      const list = r.list ?? r.data ?? [];
      for (const t of list) if (t.id && !out.has(t.id)) out.set(t.id, t);
      if (list.length < 100) break;
    }
    return [...out.values()];
  },

  /** Every transaction on one card token (sales, refunds, declines), oldest first. */
  async listByToken(tokenId: string): Promise<FortisTransaction[]> {
    const out: FortisTransaction[] = [];
    for (let page = 1; page <= 20; page++) {
      const q = listQuery(page, 100, [
        ["location_id", "=", fortisConfig().locationId],
        ["token_id", "=", tokenId],
      ]);
      q.set("order[0][key]", "created_ts");
      q.set("order[0][operator]", "asc");
      const r = await request<{ list?: FortisTransaction[]; data?: FortisTransaction[] }>("GET", `transactions?${q}`);
      const list = r.list ?? r.data ?? [];
      out.push(...list);
      if (list.length < 100) break;
    }
    return out;
  },
};

/** reason_code_id: approved / accepted. */
export const APPROVED = 1000;
/** reason_code_id: partial approval (only auth_amount was approved). */
export const PARTIAL_APPROVAL = 1201;
/** reason_code_id values that mean a capture went through. */
export const CAPTURED = new Set([1000, 1001]);
/** reason_code_id values that mean a void went through. */
export const VOIDED = new Set([1000, 1200]);
/** status_code for a voided transaction. */
export const STATUS_VOIDED = 201;

/** Fortis ids: 24 hex characters, or a UUID. */
export const FORTIS_ID = /^[0-9a-fA-F-]{24,36}$/;
