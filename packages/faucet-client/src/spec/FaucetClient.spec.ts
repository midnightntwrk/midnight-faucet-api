import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientError, FaucetClient } from "../FaucetClient.js";

const ADDRESS = "mn_addr_test1";

const respondWith = (status: number, body: string) =>
  vi.fn(() => Promise.resolve(new Response(body, { status })));

const requestTokens = () =>
  FaucetClient({ url: "http://faucet.test/api", pollInterval: 10 }).requestTokens(
    ADDRESS,
    "captcha-token",
    "1000",
  );

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    (value) => Promise.reject(new Error(`expected a rejection, got ${JSON.stringify(value)}`)),
    (error: unknown) => error,
  );

const clientErrorFrom = async (promise: Promise<unknown>): Promise<ClientError> => {
  const error = await rejectionOf(promise);
  if (!(error instanceof ClientError)) {
    throw new Error(`expected a ClientError, got ${String(error)}`);
  }
  return error;
};

describe("FaucetClient.requestTokens", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves with the confirmed drip when the server answers with JSON", async () => {
    const drip = (status: "PENDING" | "CONFIRMED") => ({
      dripId: "drip-1",
      status,
      taskStatus: status === "PENDING" ? "scheduled" : "success",
      transactionHash: status === "PENDING" ? null : "tx-1",
      error: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve(
          new Response(JSON.stringify(drip(init?.method === "POST" ? "PENDING" : "CONFIRMED")), {
            status: 200,
          }),
        ),
      ),
    );

    await expect(requestTokens()).resolves.toEqual(drip("CONFIRMED"));
  });

  it("passes the server's JSON error message through", async () => {
    vi.stubGlobal(
      "fetch",
      respondWith(400, JSON.stringify({ error: "Provided address is invalid" })),
    );

    const error = await clientErrorFrom(requestTokens());

    expect(error.type).toBe("error");
    expect(error.message).toBe("Provided address is invalid");
  });

  it.each([null, { error: "" }])(
    "reports a JSON error body without an error message (%j) as a decoding error",
    async (body) => {
      vi.stubGlobal("fetch", respondWith(400, JSON.stringify(body)));

      const error = await clientErrorFrom(requestTokens());

      expect(error.type).toBe("decoding_error");
      expect(error.message).toBe(JSON.stringify(body));
    },
  );

  it.each([200, 401, 429, 502])(
    "names the status when the body of an HTTP %i response cannot be read",
    async (status) => {
      const failingBody = new ReadableStream({
        start(controller) {
          controller.error(new TypeError("network error"));
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response(failingBody, { status }))),
      );

      const error = await clientErrorFrom(requestTokens());

      expect(error.type).toBe("error");
      expect(error.message).toBe(
        `Faucet returned HTTP ${status} but its body could not be read: network error`,
      );
    },
  );

  it("names the status when an error response is not JSON", async () => {
    vi.stubGlobal("fetch", respondWith(502, "<html><body>502 Bad Gateway</body></html>"));

    const error = await clientErrorFrom(requestTokens());

    expect(error.type).toBe("error");
    expect(error.message).toMatch(/HTTP 502/);
  });

  it("reports a network failure as a ClientError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    );

    const error = await clientErrorFrom(requestTokens());

    expect(error.type).toBe("error");
    expect(error.message).toMatch(/Could not reach the faucet: Failed to fetch/);
  });

  it("reports a successful response that is not JSON as a decoding error", async () => {
    vi.stubGlobal("fetch", respondWith(200, "<html></html>"));

    const error = await clientErrorFrom(requestTokens());

    expect(error.type).toBe("decoding_error");
    expect(error.message).toMatch(/HTTP 200/);
  });

  it("reports a successful JSON response that does not match the drip codec as a decoding error", async () => {
    vi.stubGlobal("fetch", respondWith(200, JSON.stringify({ unexpected: true })));

    const error = await clientErrorFrom(requestTokens());

    expect(error.type).toBe("decoding_error");
    expect(error.message).toMatch(/dripId/);
  });
});
