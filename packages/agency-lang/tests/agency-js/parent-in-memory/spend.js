import { agency } from "agency-lang/runtime";

// Charges `amount` dollars to the run that called it, as a paid model call
// would. The inner program uses it so the test needs no model.
export function charge(amount) {
  agency.current().addCost(amount);
}
