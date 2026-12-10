import { agency } from "agency-lang/runtime";

/** How many times the served program has paid, for test.js. */
export const charges = { count: 0 };

// Charges `amount` dollars to the run that called it, as a paid model call
// would. The served program uses it so the test needs no model.
export function charge(amount) {
  charges.count += 1;
  agency.current().addCost(amount);
}
