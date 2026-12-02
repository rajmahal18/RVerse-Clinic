// Calendar months in Philippine time, independent of the server's time zone.
export const PASSWORD_POLICY_START = Date.parse("2027-01-01T00:00:00+08:00");
const OFFSET = 8 * 60 * 60 * 1000;

export function passwordChangeDueAt(user: {
  passwordChangedAt?: Date | null;
  createdAt?: Date;
}) {
  const baseline = Math.max(
    PASSWORD_POLICY_START,
    user.passwordChangedAt?.getTime() ??
      user.createdAt?.getTime() ??
      PASSWORD_POLICY_START,
  );
  const local = new Date(baseline + OFFSET);
  const lastDay = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 4, 0),
  ).getUTCDate();
  return new Date(
    Date.UTC(
      local.getUTCFullYear(),
      local.getUTCMonth() + 3,
      Math.min(local.getUTCDate(), lastDay),
      local.getUTCHours(),
      local.getUTCMinutes(),
      local.getUTCSeconds(),
      local.getUTCMilliseconds(),
    ) - OFFSET,
  );
}

export function isPasswordChangeDue(
  user: Parameters<typeof passwordChangeDueAt>[0],
  now = new Date(Date.now()),
) {
  return now.getTime() >= passwordChangeDueAt(user).getTime();
}
