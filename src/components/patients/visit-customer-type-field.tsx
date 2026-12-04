import { unspecifiedCustomerType, visitCustomerTypes } from "@/lib/visit-customer-type";

export function VisitCustomerTypeField({ value }: { value?: string | null }) {
  return (
    <label className="grid min-w-0 gap-1 text-sm font-semibold text-slate-700">
      Customer type
      <select name="visitCustomerType" defaultValue={value ?? ""} className="h-10 w-full min-w-0 rounded-xl border bg-white px-3 font-normal">
        <option value="">Use survey type if available</option>
        {visitCustomerTypes.map((type) => <option key={type}>{type}</option>)}
        <option>{unspecifiedCustomerType}</option>
      </select>
    </label>
  );
}
