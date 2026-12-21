/**
 * The taps and errors the flash form records (signed in at /flash, or through
 * an implementor's public link). Only these shapes are accepted, and none
 * carries a name or a note. Saves and submits are logged by their own routes.
 */
import { z } from "zod";
import { DAY_RE, FLASH_METHODS, FLASH_STATUSES } from "./report";

const where = {
  clinicId: z.string().min(1).max(40).optional(),
  day: z.string().regex(DAY_RE).optional(),
};

export const FlashEvent = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("ui.flash.error"),
    reason: z.enum(["save_failed", "submit_failed", "submit_blocked", "locked", "network"]),
    status: z.number().int().min(0).max(599).optional(),
    ...where,
  }),
  z.object({ action: z.literal("ui.flash.add_consult"), source: z.enum(["walk_in", "booked"]), ...where }),
  z.object({ action: z.literal("ui.flash.remove_consult"), fromCallCenter: z.boolean(), hadResult: z.boolean(), ...where }),
  z.object({
    action: z.literal("ui.flash.set_status"),
    status: z.enum(FLASH_STATUSES).nullable(),
    fromCallCenter: z.boolean(),
    paidInRevos: z.boolean(),
    ...where,
  }),
  z.object({ action: z.literal("ui.flash.set_method"), method: z.enum(FLASH_METHODS), prefilled: z.boolean(), ...where }),
  z.object({ action: z.literal("ui.flash.rpa_toggle"), checked: z.boolean(), ...where }),
]);

