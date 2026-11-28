import { describe, expect, it } from "vitest";
import * as publicEntry from "./public.js";

// `agency-lang/config` is what other packages import, so each name on it is
// a promise. The helpers behind runOptionsFromFlags stay internal.
describe("agency-lang/config", () => {
  it("exports runOptionsFromFlags", () => {
    expect(typeof publicEntry.runOptionsFromFlags).toBe("function");
  });

  it.each(["resolveBudget", "fieldsOutsideHostConfig", "loadConfigSafe", "HOST_CONFIG_PATHS"])(
    "does not export %s",
    (internal) => {
      expect(publicEntry).not.toHaveProperty(internal);
    },
  );
});
