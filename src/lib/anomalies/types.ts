export type AnomalyItem = { kind: string; clinicId: string | null; customerId: string | null; title: string; detail: string; since: Date; href: string };
export type AnomalyCheck = { kind: string; label: string; run(now: Date): Promise<AnomalyItem[]> };
