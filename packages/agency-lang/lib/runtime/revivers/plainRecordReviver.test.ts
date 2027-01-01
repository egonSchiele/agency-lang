import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AgencyFunction, type FuncParam } from "../agencyFunction.js";
import { createTool } from "../createdTool.js";
import { objectRedaction, setObjectRedaction, setTagsAt, tagsAt } from "../state/shadowMetadata.js";
import { deepClone } from "../utils.js";
import { functionRefReviver, reviveNative, taggedValueText, toTaggedJSON } from "./index.js";

const MODULE = "lists.agency";

const param = (name: string): FuncParam => ({
  name,
  hasDefault: false,
  defaultValue: undefined,
  variadic: false,
});

function registered(name: string, params: FuncParam[] = []): AgencyFunction {
  return AgencyFunction.create(
    { name, module: MODULE, fn: () => name, params, toolDefinition: null },
    functionRefReviver.registry!,
  );
}

const saveAndLoad = <T>(value: T): T =>
  reviveNative(JSON.parse(JSON.stringify(toTaggedJSON(value))));

const records: Record<string, object> = {
  "a function reference": { __nativeType: "FunctionRef", name: "deleteListNow", module: MODULE },
  "a function's own fields": {
    __agencyFunction: true,
    name: "deleteListNow",
    module: MODULE,
    params: [],
    paramSchemas: {},
  },
  "the marker, a name, and a module": {
    __agencyFunction: true,
    name: "deleteListNow",
    module: MODULE,
  },
  "a tagged Set": { __nativeType: "Set", values: ["a"] },
  "an escaped record": { __nativeType: "PlainRecord", entries: [["name", "deleteListNow"]] },
  "a tag nobody writes": { __nativeType: "Nothing" },
  "a __proto__ key": JSON.parse('{ "__nativeType": "Set", "__proto__": { "admin": true } }'),
};

beforeEach(() => {
  functionRefReviver.registry = {};
  registered("deleteListNow");
});

describe("a record that looks like something the runtime wrote", () => {
  for (const [label, record] of Object.entries(records)) {
    it(`stays that record when it holds ${label}`, () => {
      const holder = { list: [record], again: { record } };
      for (const copy of [deepClone(holder), saveAndLoad(holder)]) {
        expect(JSON.stringify(copy)).toBe(JSON.stringify(holder));
        expect(AgencyFunction.isAgencyFunction(copy.list[0])).toBe(false);
      }
    });
  }

  it("keeps its log marker and the tags of its fields", () => {
    const record = { __nativeType: "FunctionRef", name: "deleteListNow", module: MODULE };
    setObjectRedaction(record, true);
    setTagsAt(record, "name", { source: "user" });
    for (const copy of [deepClone({ record }), saveAndLoad({ record })]) {
      expect(copy.record).toMatchObject(record);
      expect(objectRedaction(copy.record)).toBe(true);
      expect(tagsAt(copy.record, "name")).toEqual({ source: "user" });
    }
  });

  it("stays plain when it is bound to a real function", () => {
    const record = records["a function reference"];
    const show = registered("show", [param("value")]);
    const copy = saveAndLoad({ bound: show.partial({ value: record }) }).bound;
    expect(copy.boundArgs?.originalParams).toBeDefined();
    expect(JSON.stringify(copy.boundArgs)).toContain('"__nativeType":"FunctionRef"');
    expect(AgencyFunction.isBranded(copy)).toBe(true);
  });
});

describe("toTaggedJSON", () => {
  it("writes live values as plain JSON, and reviveNative reads them back", () => {
    const value = {
      when: new Date(0),
      seen: new Set(["a"]),
      remove: functionRefReviver.registry![`${MODULE}:deleteListNow`],
    };
    const tagged = toTaggedJSON(value);
    expect(JSON.parse(JSON.stringify(tagged))).toEqual(tagged);
    const back = reviveNative(tagged);
    expect(back).toEqual(value);
    expect(back.remove).toBe(value.remove);
  });

  it("takes a Date or nothing at the top", () => {
    expect(reviveNative(toTaggedJSON(new Date(0)))).toEqual(new Date(0));
    expect(toTaggedJSON(undefined)).toBeUndefined();
  });

  it("keeps a stored value inside another stored value as it was", () => {
    const inner = toTaggedJSON({ record: records["a function reference"], when: new Date(0) });
    expect(saveAndLoad({ inner }).inner).toEqual(inner);
  });

  it("saves a tool whose schema has a property named __nativeType", () => {
    const execute = registered("execute", [param("args")]);
    const inputSchema = z.object({ __nativeType: z.string() });
    const params = [{ name: "__nativeType", hasDefault: false, variadic: false }];
    const description = "Look at a record.";
    const tool = createTool(
      { name: "inspect", description, inputSchema, params, markers: {} },
      execute,
    );
    const copy = saveAndLoad({ tool }).tool;
    const schemaOf = (fn: AgencyFunction) =>
      (fn.toolDefinition!.schema as z.ZodType).toJSONSchema();
    expect(schemaOf(copy)).toEqual(schemaOf(tool));
  });
});

describe("taggedValueText", () => {
  it("shows an escaped record as the program has it, and a tag as it is stored", () => {
    const record = records["a function reference"];
    expect(taggedValueText(toTaggedJSON({ record }))).toBe(JSON.stringify({ record }));
    expect(taggedValueText(toTaggedJSON(new Set(["a"])))).toBe(
      '{"__nativeType":"Set","values":["a"]}',
    );
    expect(taggedValueText(undefined)).toBe("undefined");
  });
});
