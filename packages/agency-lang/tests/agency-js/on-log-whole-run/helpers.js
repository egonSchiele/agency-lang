import { agency } from "agency-lang/runtime";

/** Charges the run, as a paid call would. */
export function chargeFor(amount) {
  agency.addCost(amount);
  return amount;
}

export const LATE_MS = 200;

/** Fails after the race it was in, and the run, are over. */
export async function failLate() {
  await new Promise((resolve) => setTimeout(resolve, LATE_MS));
  throw new Error("late failure");
}
