export const visitCustomerTypes = ["Employee", "Dependent", "Visitor"] as const;
export const unspecifiedCustomerType = "Did not specify";

export function parseVisitCustomerType(value: FormDataEntryValue | null) {
  if (value === "" || value === null) return null;
  if (value === unspecifiedCustomerType) return value;
  const type = visitCustomerTypes.find((option) => option === value);
  if (!type) throw new Error("Select a valid customer type.");
  return type;
}
