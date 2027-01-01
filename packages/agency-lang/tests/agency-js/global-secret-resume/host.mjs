// The fake provider host both stages use. It counts what it was asked for.
import { nodeHost } from "agency-lang/runtime";

export function providerHost(credential) {
  const seen = { credentialReads: [], requests: [] };
  const host = nodeHost({
    functions: {
      readCredential: {
        interrupt: { effect: "provider::credential", message: "Read this account's key?" },
        run: async ({ account }) => {
          seen.credentialReads.push(account);
          return credential;
        },
      },
      transmit: {
        run: async ({ url, authorization }) => {
          seen.requests.push({ url, authorization });
          return "created";
        },
      },
    },
  });
  // The provider's API, for the standard library's `fetch`. Nothing leaves
  // this process.
  host.network.fetch = async (input, init) => {
    const headers = new Headers(init?.headers ?? input.headers);
    seen.requests.push({ url: String(input.url ?? input), authorization: headers.get("authorization") });
    return new Response("two droplets", { headers: { "content-type": "text/plain" } });
  };
  return { host, seen };
}
