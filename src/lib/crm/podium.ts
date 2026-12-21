/**
 * Podium "connector": honest about what exists today.
 *
 * Podium's API is for approved partner apps only (OAuth 2.0, an app RevOS has
 * to apply for in Podium's developer portal). Its published scopes include
 * creating appointments (write_appointments), but there's no documented way to
 * read a location's appointments back, so two-way booking isn't possible from
 * Podium alone. Until RevOS's Podium app is approved, connecting records that
 * the clinic asked (status "pending"); nothing is called.
 */
import { CrmError, type ConnectOutcome, type CrmAdapter } from "./types";

async function connect(): Promise<ConnectOutcome> {
  return { status: "pending", credentials: null, accountLabel: null, externalId: null, step: { kind: "requested" } };
}

export const podium: CrmAdapter = {
  provider: "podium",
  label: "Podium",
  unavailableReason: () => null,
  connectFields: [],
  connect,
  async fetchLeads() {
    throw new CrmError("Podium isn't connected to RevOS yet. RevOS is applying for Podium API access.", "unavailable");
  },
};
