const module = "tests/agency-js/plain-records-stay-plain/agent.agency";

/** Records that look like something the runtime wrote. The first two name a
 *  function the agent has registered. */
export const records = [
  {
    __agencyFunction: true,
    name: "deleteListNow",
    module,
    registeredName: "deleteListNow",
    params: [],
    paramSchemas: {},
  },
  { __nativeType: "FunctionRef", name: "deleteListNow", module },
  { __nativeType: "Set", values: ["a"] },
  { __nativeType: "PlainRecord", entries: [["__nativeType", "FunctionRef"], ["name", "deleteListNow"]] },
];

/** "plain" when `text` is exactly the records it was given. */
export function verdict(text, expected = records) {
  return text === JSON.stringify(expected) ? "plain" : `changed: ${text}`;
}

export function eachVerdict(texts) {
  return texts.map((text, index) => verdict(text, records[index]));
}
