/**
 * Invoices for what a clinic owes RevOS (money it collected itself). They're
 * records: the clinic pays by check or transfer and a person records it here.
 * There's no pay link: RevOS's patient pay page would book the payment as a
 * patient sale, which it isn't.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { PayoutError } from "./errors";
import { dayToDate } from "./rules";
import type { Day } from "../call-center/time";

type Tx = Prisma.TransactionClient;

/** The clinic's next invoice number: one more than its highest number so far. */
export async function nextInvoiceNumber(tx: Tx, clinicId: string): Promise<string> {
  const rows = await tx.clinicInvoice.findMany({ where: { clinicId }, select: { number: true } });
  let max = 0;
  for (const r of rows) {
    const n = Number.parseInt(r.number.replace(/\D/g, ""), 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1).padStart(3, "0");
}

export const remainingCents = (inv: { amountCents: number; paidCents: number }) => Math.max(0, inv.amountCents - inv.paidCents);

/** A one-off invoice (not from a payout run). */
export async function createInvoice(input: { clinicId: string; amountCents: number; issuedOn: Day; dueOn: Day | null; kind?: string | null; note?: string | null; actorId: string }) {
  if (input.amountCents <= 0) throw new PayoutError("Enter an amount above $0.");
  const clinic = await prisma.clinic.findUnique({ where: { id: input.clinicId }, select: { id: true } });
  if (!clinic) throw new PayoutError("Clinic not found.", 404);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.$transaction(async (tx) =>
        tx.clinicInvoice.create({
          data: {
            clinicId: input.clinicId,
            number: await nextInvoiceNumber(tx, input.clinicId),
            issuedOn: dayToDate(input.issuedOn),
            dueOn: input.dueOn ? dayToDate(input.dueOn) : null,
            amountCents: input.amountCents,
            kind: input.kind?.trim() || null,
            note: input.note?.trim() || null,
            createdById: input.actorId,
          },
        }),
      );
    } catch (e) {
      // Two invoices at once took the same number: take the next one.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002" && attempt < 2) continue;
      throw e;
    }
  }
  throw new PayoutError("Couldn't number the invoice. Try again.", 409);
}

/** Record a payment the clinic made. Never more than what's left. */
export async function recordInvoicePayment(input: { invoiceId: string; amountCents: number; paidOn: Day; note?: string | null; actorId: string }) {
  if (input.amountCents <= 0) throw new PayoutError("Enter an amount above $0.");
  return prisma.$transaction(async (tx) => {
    const inv = await tx.clinicInvoice.findUnique({ where: { id: input.invoiceId } });
    if (!inv) throw new PayoutError("Invoice not found.", 404);
    if (inv.status === "void") throw new PayoutError("This invoice was voided.", 409);
    const left = remainingCents(inv);
    if (input.amountCents > left) throw new PayoutError(`Only ${(left / 100).toFixed(2)} is left on this invoice.`);
    const paidCents = inv.paidCents + input.amountCents;
    // Only on the state we read (two people recording at once can't overpay it).
    const done = await tx.clinicInvoice.updateMany({
      where: { id: inv.id, paidCents: inv.paidCents, status: inv.status },
      data: { paidCents, status: paidCents >= inv.amountCents ? "paid" : "open" },
    });
    if (done.count !== 1) throw new PayoutError("Someone just recorded a payment on this invoice. Reload and try again.", 409);
    const payment = await tx.clinicInvoicePayment.create({
      data: { invoiceId: inv.id, amountCents: input.amountCents, paidOn: dayToDate(input.paidOn), note: input.note?.trim() || null, createdById: input.actorId },
    });
    return { invoice: { ...inv, paidCents, status: paidCents >= inv.amountCents ? "paid" : "open" }, paymentId: payment.id };
  });
}

/** Void an invoice nobody has paid on. A payout run's invoice is undone by reopening the run. */
export async function voidInvoice(invoiceId: string) {
  return prisma.$transaction(async (tx) => {
    const inv = await tx.clinicInvoice.findUnique({ where: { id: invoiceId }, include: { payoutRun: { select: { id: true } }, payments: { select: { id: true } } } });
    if (!inv) throw new PayoutError("Invoice not found.", 404);
    if (inv.status === "void") throw new PayoutError("This invoice is already void.", 409);
    if (inv.payments.length > 0) throw new PayoutError("The clinic already paid on this invoice, so it can't be voided.", 409);
    if (inv.payoutRun) throw new PayoutError("This invoice came from a payout run. Reopen the run instead.", 409);
    await tx.clinicInvoice.update({ where: { id: inv.id }, data: { status: "void" } });
    return inv;
  });
}
