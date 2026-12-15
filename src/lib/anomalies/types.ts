/**
 * Lisa's anomaly queue: checks that each list what doesn't line up, one item
 * per case, linked to where to fix it. Each area of RevOS exports its own
 * checks (money: src/lib/anomalies/money.ts).
 */
export type AnomalyItem = { kind: string; clinicId: string | null; customerId: string | null; title: string; detail: string; since: Date; href: string };

export type AnomalyCheck = { kind: string; label: string; run(now: Date): Promise<AnomalyItem[]> };
