import { describe, it, expect, vi, afterEach } from "vitest";
import { _exit, _setEnv, _urlHost } from "./system.js";
import { REFUSED_SET_ENV } from "../runtime/childModelCalls.js";
import { setSubprocessRunInfo } from "../runtime/subprocessRunInfo.js";
import { StatelogClient } from "../statelogClient.js";

describe("_urlHost", () => {
  it("returns the hostname of a URL", () => {
    expect(_urlHost("https://example.com/a/b?c=d")).toBe("example.com");
  });

  it("returns the whole string when there is no hostname", () => {
    expect(_urlHost("not a url")).toBe("not a url");
    expect(_urlHost("mailto:user@example.com")).toBe("mailto:user@example.com");
  });
});

describe("_setEnv", () => {
  const NAME = "AGENCY_SET_ENV_TEST";

  afterEach(() => {
    setSubprocessRunInfo({ depth: 0 });
    delete process.env[NAME];
  });

  it("sets a variable in a child whose model calls are not held", () => {
    setSubprocessRunInfo({ depth: 1 });
    _setEnv(NAME, "a");
    expect(process.env[NAME]).toBe("a");
  });

  // `setEnv` checks before it asks too. This is the check for a resume that
  // turned the limit on while the question was open.
  it("refuses in a child whose model calls are held", () => {
    setSubprocessRunInfo({ depth: 1, modelCalls: { baseUrls: [], apiKeys: [] } });
    expect(() => _setEnv(NAME, "a")).toThrow(REFUSED_SET_ENV);
    expect(process.env[NAME]).toBeUndefined();
  });
});

describe("_exit", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("waits for log POSTs still in flight before exiting", async () => {
    let resolveFetch: (response: Response) => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const client = new StatelogClient({
      host: "https://example.invalid",
      apiKey: "secret",
      projectId: "p",
      traceId: "t",
      debugMode: false,
      observability: true,
      requestTimeoutMs: 60_000,
    });
    await client.debug("last event", {});

    const exiting = _exit(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exitSpy).not.toHaveBeenCalled();

    resolveFetch(new Response("", { status: 200 }));
    await exiting;
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
