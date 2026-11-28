import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { minimalAutoApprovePolicy } from "../runtime/builtinPolicies.js";
import type { Policy } from "../runtime/policy.js";
import { safeDeleteDirectoryWithin } from "../utils.js";
import {
  _createLibraryPolicy,
  _describeLibraryPolicy,
  _libraryPolicyFile,
  _listLibraryPolicies,
  _removeLibraryPolicy,
} from "./agentPolicyLibrary.js";

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = fs.mkdtempSync(path.join(process.cwd(), ".policy-library-test-"));
  try {
    await fn(home);
  } finally {
    expect(safeDeleteDirectoryWithin(process.cwd(), home).success).toBe(true);
  }
}

const strict: Policy = { "std::write": [{ action: "reject" }] };

function policiesDir(home: string): string {
  return path.join(home, "policies");
}

function create(home: string, name: string, description = "", policy: Policy = strict) {
  return _createLibraryPolicy({ home, name, description, policy });
}

describe("the policy library", () => {
  it("creates a policy and lists it with its name and description", async () => {
    await withHome(async (home) => {
      const made = await create(home, "Strict", "Asks first");
      const file = path.join(policiesDir(home), "strict.json");
      expect(made).toEqual({
        success: true,
        value: { id: "strict", name: "Strict", description: "Asks first", file },
      });
      const listed = await _listLibraryPolicies(home);
      expect(listed).toEqual({
        success: true,
        value: [{ id: "strict", name: "Strict", description: "Asks first", file }],
      });
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(strict);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });
  });

  it("lists nothing when there is no policies folder", async () => {
    await withHome(async (home) => {
      expect(await _listLibraryPolicies(home)).toEqual({ success: true, value: [] });
    });
  });

  it("makes valid unique ids from awkward names", async () => {
    await withHome(async (home) => {
      const names = ["Minimal", "default", "", "Политика", "../x", "Strict", "Strict"];
      const ids: string[] = [];
      for (const name of names) {
        const made = await create(home, name);
        if (!made.success) throw new Error(made.error);
        ids.push(made.value.id);
      }
      expect(ids).toEqual([
        "minimal-2",
        "default-2",
        "policy",
        "policy-2",
        "x",
        "strict",
        "strict-2",
      ]);
      for (const id of ids) {
        expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/);
      }
    });
  });

  it("keeps an id within 40 characters", async () => {
    await withHome(async (home) => {
      const made = await create(home, "Release candidate review and verification, every step");
      if (!made.success) throw new Error(made.error);
      expect(made.value.id.length).toBeLessThanOrEqual(40);
      expect(made.value.id).not.toMatch(/-$/);
    });
  });

  it("never writes over a policy when two are made with one name at once", async () => {
    await withHome(async (home) => {
      const other: Policy = { "std::read": [{ action: "approve" }] };
      const [first, second] = await Promise.all([
        create(home, "Strict", "", strict),
        create(home, "Strict", "", other),
      ]);
      if (!first.success || !second.success) throw new Error("a create failed");
      expect(new Set([first.value.id, second.value.id])).toEqual(new Set(["strict", "strict-2"]));
      expect(JSON.parse(fs.readFileSync(first.value.file, "utf8"))).toEqual(strict);
      expect(JSON.parse(fs.readFileSync(second.value.file, "utf8"))).toEqual(other);
    });
  });

  it("never gives out an id the caller says is still in use", async () => {
    await withHome(async (home) => {
      const made = await _createLibraryPolicy({
        home,
        name: "Strict",
        description: "",
        policy: strict,
        avoid: ["strict", "strict-2"],
      });
      expect(made.success && made.value.id).toBe("strict-3");
    });
  });

  it("refuses a policy that isn't valid and writes nothing", async () => {
    await withHome(async (home) => {
      const bad = { "std::write": "approve" } as unknown as Policy;
      const made = await create(home, "Bad", "", bad);
      expect(made.success).toBe(false);
      expect(fs.existsSync(policiesDir(home)) ? fs.readdirSync(policiesDir(home)) : []).toEqual([]);
    });
  });

  it("describe changes only the meta file", async () => {
    await withHome(async (home) => {
      const made = await create(home, "Strict", "Asks first");
      if (!made.success) throw new Error(made.error);
      const before = fs.readFileSync(made.value.file, "utf8");
      expect(
        await _describeLibraryPolicy({ home, id: "strict", name: "Careful", description: "" }),
      ).toEqual({ success: true, value: null });
      expect(fs.readFileSync(made.value.file, "utf8")).toBe(before);
      const listed = await _listLibraryPolicies(home);
      expect(listed.success && listed.value[0]).toMatchObject({
        id: "strict",
        name: "Careful",
        description: null,
      });
    });
  });

  it("a broken meta file lists the policy with no name", async () => {
    await withHome(async (home) => {
      await create(home, "Strict", "Asks first");
      fs.writeFileSync(path.join(policiesDir(home), "strict.meta.json"), "{not json");
      const listed = await _listLibraryPolicies(home);
      expect(listed.success && listed.value).toEqual([
        {
          id: "strict",
          name: null,
          description: null,
          file: path.join(policiesDir(home), "strict.json"),
        },
      ]);
    });
  });

  it("the list skips meta files and files whose names aren't ids", async () => {
    await withHome(async (home) => {
      fs.mkdirSync(policiesDir(home));
      fs.writeFileSync(path.join(policiesDir(home), "My Policy.json"), JSON.stringify(strict));
      fs.writeFileSync(
        path.join(policiesDir(home), "lonely.meta.json"),
        JSON.stringify({ name: "x" }),
      );
      fs.writeFileSync(path.join(policiesDir(home), "notes.txt"), "hi");
      expect(await _listLibraryPolicies(home)).toEqual({ success: true, value: [] });
    });
  });

  it("lists by name, falling back to the id, ignoring case", async () => {
    await withHome(async (home) => {
      await create(home, "zeta");
      await create(home, "Alpha");
      fs.writeFileSync(path.join(policiesDir(home), "beta.json"), JSON.stringify(strict));
      const listed = await _listLibraryPolicies(home);
      expect(listed.success && listed.value.map((entry) => entry.id)).toEqual([
        "alpha",
        "beta",
        "zeta",
      ]);
    });
  });

  it("remove deletes the policy and its meta", async () => {
    await withHome(async (home) => {
      await create(home, "Strict", "Asks first");
      expect(await _removeLibraryPolicy({ home, id: "strict" })).toEqual({
        success: true,
        value: null,
      });
      expect(fs.readdirSync(policiesDir(home))).toEqual([]);
      expect(await _removeLibraryPolicy({ home, id: "strict" })).toEqual({
        success: false,
        error: "No policy strict.",
      });
    });
  });

  it("_libraryPolicyFile refuses ids that aren't plain, and the reserved names", () => {
    for (const id of ["..", "a/b", "default", "minimal", "", "Strict", "-x"]) {
      expect(_libraryPolicyFile({ home: "/h", id }).success).toBe(false);
    }
    expect(_libraryPolicyFile({ home: "/h", id: "strict" })).toEqual({
      success: true,
      value: path.join("/h", "policies", "strict.json"),
    });
  });

  it("the built-in policies are valid library policies", async () => {
    await withHome(async (home) => {
      const made = await create(home, "Copy", "", minimalAutoApprovePolicy);
      expect(made.success).toBe(true);
    });
  });
});
