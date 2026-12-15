/**
 * Every check on the anomaly queue (Admin → Anomalies). A check (types.ts)
 * returns what it finds now; run.ts keeps the queue in step: new items open,
 * items a check no longer finds clear, and resolved items stay resolved until
 * their facts change.
 *
 * Rules for a check:
 *  - Every item's kind is the check's kind.
 *  - One item per kind per patient: items with a customerId are keyed by it;
 *    items without one (a flash report row, a lead) by their href.
 *  - Keep title and detail the same for the same facts (absolute dates and
 *    amounts, never "3 days ago"): a changed text reopens a resolved item.
 *  - No patient names in title or detail; the queue shows the patient.
 *  - href: `/clinic/customers/<id>` for a patient (opened through clinic
 *    impersonation), or any admin path.
 */
import { churnChecks } from "./churn";
import { flowChecks } from "./flows";
import { moneyChecks } from "./money";
import { scheduleChecks } from "./schedule";
import type { AnomalyCheck } from "./types";

export const allChecks: AnomalyCheck[] = [...churnChecks, ...flowChecks, ...scheduleChecks, ...moneyChecks];
