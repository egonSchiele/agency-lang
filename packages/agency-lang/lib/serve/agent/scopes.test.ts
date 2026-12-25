import { describe, expect, it } from "vitest";
import type { Caller } from "../../runtime/connections/messages.js";
import type { StoredConnection } from "./connectionStore.js";
import { holdsScope, withoutStarRules } from "./scopes.js";

const caller: Caller = {
  name: "perry",
  verified: false,
  sameUser: false,
  address: "10.0.0.2",
  callback: null,
};

function connection(proof: Partial<Caller>, scopes: string[]): StoredConnection {
  return {
    id: "conn-0123456789ab",
    secretHash: "",
    caller: { ...caller, ...proof },
    keyHash: null,
    createdAt: 0,
    scopes,
    callerTools: [],
    messages: [],
  };
}

describe("holdsScope", () => {
  it("is true for a verified caller whose connection has the scope", () => {
    expect(holdsScope(connection({ verified: true }, ["parent"]), "parent")).toBe(true);
  });

  it("is true for a caller that runs as the same user", () => {
    expect(holdsScope(connection({ sameUser: true }, ["parent"]), "parent")).toBe(true);
  });

  it("is false for a proven caller whose connection has none", () => {
    expect(holdsScope(connection({ verified: true }, []), "parent")).toBe(false);
  });

  // A scope written into the file by hand must do nothing for a name
  // nobody proved.
  it("is false for an unverified caller, whatever its scopes say", () => {
    expect(holdsScope(connection({}, ["parent"]), "parent")).toBe(false);
  });
});

describe("withoutStarRules", () => {
  it("drops the rules for every effect, and keeps the named ones", () => {
    const policy = {
      "*": [{ action: "approve" as const }],
      "std::connectionScope": [{ action: "reject" as const }],
    };
    expect(withoutStarRules(policy)).toEqual({
      "std::connectionScope": [{ action: "reject" }],
    });
    expect(policy["*"]).toHaveLength(1);
  });
});
