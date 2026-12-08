import { describe, expect, it } from "vitest";
import { memoryHost } from "../../host/memoryHost.js";
import { fileConnectionStore, isConnectionId } from "./connectionStore.js";
import type { Caller } from "../../runtime/connections/messages.js";

const HOME = "/home/me/.agency";

const perry: Caller = {
  name: "perry",
  verified: true,
  sameUser: false,
  address: "10.0.0.2",
  callback: null,
};
const stranger: Caller = {
  name: "x",
  verified: false,
  sameUser: false,
  address: "10.0.0.9",
  callback: null,
};

function setup() {
  const host = memoryHost({ variables: { AGENCY_HOME: HOME }, files: {} });
  return { host, store: fileConnectionStore(host) };
}

describe("the connection store", () => {
  it("creates a connection with an id and a secret", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    expect(made.id).toMatch(/^conn-[0-9a-f]{12}$/);
    expect(made.secret).toMatch(/^[0-9a-f]{32}$/);
  });

  it("opens a connection with its own secret", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    const opened = await store.open(made.id, made.secret);
    expect(opened?.caller).toEqual(perry);
    expect(opened?.keyHash).toBe("key-hash");
    expect(opened?.messages).toEqual([]);
  });

  it("refuses a wrong secret, an unknown id, and another connection's secret", async () => {
    const { store } = setup();
    const one = await store.create(perry, "key-hash");
    const two = await store.create(stranger, null);
    expect(await store.open(one.id, "0".repeat(32))).toBeNull();
    expect(await store.open("conn-000000000000", one.secret)).toBeNull();
    expect(await store.open(one.id, two.secret)).toBeNull();
  });

  it("never turns text that is not an id into a path", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    expect(isConnectionId("../../x")).toBe(false);
    expect(await store.open("../../x", made.secret)).toBeNull();
    expect(await store.open(`${made.id}/../${made.id}`, made.secret)).toBeNull();
  });

  it("does not keep the secret", async () => {
    const { host, store } = setup();
    const made = await store.create(perry, "key-hash");
    const root = await host.files.root(`${HOME}/connections/${made.id}`);
    const text = await host.files.readText(root, "connection.json");
    expect(text).not.toContain(made.secret);
    expect(text).toContain("perry");
  });

  it("saves and returns the conversation", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    const messages = [{ role: "user" as const, content: "hello" }];
    await store.saveMessages(made.id, messages);
    expect((await store.open(made.id, made.secret))?.messages).toEqual(messages);
  });

  it("reads a connection stored before callers had sameUser as not the same user", async () => {
    const { host, store } = setup();
    const made = await store.create(perry, "key-hash");
    const root = await host.files.root(`${HOME}/connections/${made.id}`);
    const stored = JSON.parse(await host.files.readText(root, "connection.json"));
    delete stored.caller.sameUser;
    await host.files.writeText(root, "connection.json", JSON.stringify(stored));
    expect((await store.open(made.id, made.secret))?.caller.sameUser).toBe(false);
  });
});
