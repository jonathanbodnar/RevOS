import { requireClinicContext } from "@/lib/session";
import { NewCustomerForm } from "./form";

export default async function NewCustomerPage() {
  // The front desk doesn't add patients (POST /api/clinic/customers refuses
  // them): this sends them back to the patient list.
  await requireClinicContext();
  return (
    <div className="max-w-2xl">
      <div className="card-pad">
        <h2 className="text-base font-semibold text-slate-900">Add customer</h2>
        <p className="text-sm text-slate-500 mt-1 mb-6">
          Cards are saved to Premier Wellness&apos;s Fortis account when you add
          one to the patient.
        </p>
        <NewCustomerForm />
      </div>
    </div>
  );
}
