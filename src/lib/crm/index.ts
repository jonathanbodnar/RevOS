/** CRM connector registry. */
import { aestheticRecord } from "./aesthetic-record";
import { boulevard } from "./boulevard";
import { mindbody } from "./mindbody";
import { podium } from "./podium";
import type { CrmAdapter, CrmProvider } from "./types";
import { zenoti } from "./zenoti";

export const ADAPTERS: Record<CrmProvider, CrmAdapter> = {
  zenoti,
  mindbody,
  boulevard,
  podium,
  aesthetic_record: aestheticRecord,
};

export function adapterFor(provider: CrmProvider): CrmAdapter {
  return ADAPTERS[provider];
}

export { CRM_PROVIDERS, isCrmProvider, CrmError, crmErrorStatus } from "./types";
export type { CrmProvider, ConnectStep, ConnectField } from "./types";
