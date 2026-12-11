import {
  dripRequestCodec,
  dripResponseCodec,
  DripResponse,
  ErrorResponse,
  errorResponseCodec,
  FaucetClientRequests,
  WalletAddress,
} from "@midnightntwrk/faucet-internal-api";
import { either } from "fp-ts";
import * as t from "io-ts";
import { PathReporter } from "io-ts/lib/PathReporter.js";
import { catchError, distinctUntilChanged, from, of, shareReplay, switchMap, timer } from "rxjs";

/**
 * FaucetClient-specific subclass of `Error`
 */
export class ClientError extends Error {
  /**
   * Error type. Following values are expected:
   *
   * - "decoding_error" -- to indicate decoding of request or response payload failed (is generally not expected when using the client)
   * - "error" -- to indicate general/unexpected error that occurred when processing a request
   * - "auth_error" -- to indicate authentication error
   * - "rate_limit_error" -- to indicate exceeding rate limit set in place
   */
  public readonly type: ErrorResponse["status"];

  constructor(type: ErrorResponse["status"], message: string) {
    super(message);
    this.type = type;
  }
}

const parseResponse =
  <T>(codec: t.Type<T, unknown, unknown>) =>
  (response: unknown): Promise<T> => {
    const decodeResult = codec.decode(response);

    return either.fold(
      (errors: t.Errors) =>
        Promise.resolve(errors)
          .then(t.failures)
          .then(PathReporter.report)
          .then((array) => array.join("\n"))
          .then((message) => Promise.reject(new ClientError("decoding_error", message))),
      (value: T) => Promise.resolve(value),
    )(decodeResult);
  };

const parseDripResponse = parseResponse(dripResponseCodec);

// The drip routes answer errors as `{ error: string }` rather than the `ErrorResponse` shape.
const dripErrorBodyCodec = t.type({ error: t.string });
type DripErrorBody = t.TypeOf<typeof dripErrorBodyCodec>;

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// parseJSON rejects only with ClientErrors, so the caller never falls back to a generic message that hides
// which response actually came back.

// A connection that drops part-way through the body fails here, after fetch itself has resolved.
const readText = (response: { status: number; text(): Promise<string> }): Promise<string> =>
  response
    .text()
    .catch((error: unknown) =>
      Promise.reject(
        new ClientError(
          "error",
          `Faucet returned HTTP ${response.status} but its body could not be read: ${describeError(error)}`,
        ),
      ),
    );

// A proxy or CDN in front of the faucet can answer with an HTML page instead of the API's JSON.
const readJSON = (
  response: { status: number; text(): Promise<string> },
  onNotJSON: (status: number) => ClientError,
): Promise<unknown> =>
  readText(response).then((text) =>
    either.fold(
      (error: ClientError) => Promise.reject(error),
      (parsed: unknown) => Promise.resolve(parsed),
    )(
      either.tryCatch(
        (): unknown => JSON.parse(text),
        () => onNotJSON(response.status),
      ),
    ),
  );

const parseJSON = async (response: {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}): Promise<unknown> => {
  if (response.ok) {
    return readJSON(
      response,
      (status) =>
        new ClientError("decoding_error", `Faucet returned HTTP ${status} with a non-JSON body`),
    );
  } else if (!response.ok && response.status === 401) {
    return readText(response).then((text) => Promise.reject(new ClientError("auth_error", text)));
  } else if (!response.ok && response.status === 429) {
    return readText(response).then((text) =>
      Promise.reject(new ClientError("rate_limit_error", text)),
    );
  } else {
    return readJSON(
      response,
      (status) => new ClientError("error", `Faucet returned HTTP ${status} with a non-JSON body`),
    ).then((parsed) => {
      const maybeKnownError = errorResponseCodec.decode(parsed);
      const error = either.fold(
        () =>
          either.fold(
            () => new ClientError("decoding_error", JSON.stringify(parsed)),
            ({ error }: DripErrorBody) =>
              error === ""
                ? new ClientError("decoding_error", JSON.stringify(parsed))
                : new ClientError("error", error),
          )(dripErrorBodyCodec.decode(parsed)),
        (err: ErrorResponse) => new ClientError(err.status, err.message),
      )(maybeKnownError);

      return Promise.reject(error);
    });
  }
};

/**
 * Client's entrypoint. It takes  and (optionally) fetch function to use.
 * @param url - API url, like `http://localhost:5300/api` in local development
 * @param pollInterval - how often check request status
 * @param fetchFn - fetch function to use. By default it is `global.fetch`, but in case of additional
 *   configurations needed it is possible to override it with any compatible function
 */

interface FaucetClientI {
  url: string;
  pollInterval: number;
}
export const FaucetClient = ({
  url,
  pollInterval = 10_000,
}: FaucetClientI): FaucetClientRequests => {
  const pollForResponse = (dripId: string, errorRetriesLeft = 100): Promise<DripResponse> => {
    const makeCall = (): Promise<DripResponse> => {
      return fetch(`${url}/drips/${dripId}`, {
        headers: {
          "Content-Type": "application/json",
        },
      })
        .then(parseJSON)
        .then(parseDripResponse);
    };

    const delay = () =>
      new Promise((resolve) => {
        setTimeout(
          resolve,
          pollInterval + Math.round((Math.random() * 2 * pollInterval) / 5 - pollInterval / 5),
        ); // By default every 10s +/- 2s
      });

    return delay()
      .then(() => makeCall())
      .then(
        (drip) => {
          switch (drip.status) {
            case "PENDING":
              return pollForResponse(dripId, errorRetriesLeft);
            case "CONFIRMED":
              return Promise.resolve(drip);
            case "FAILED":
              return Promise.reject(new ClientError("error", drip.error ?? "Drip failed"));
          }
        },
        (error) => {
          // eslint-disable-next-line no-console
          console.error("Got error from faucet", error);
          if (errorRetriesLeft >= 1) {
            return pollForResponse(dripId, errorRetriesLeft - 1);
          } else {
            throw new ClientError("error", String(error));
          }
        },
      );
  };

  const healthStatus$ = timer(0, 30_000).pipe(
    switchMap(() =>
      from(
        fetch(`${url}/health`)
          .then((response) => response.json())
          .then((data) => {
            const status =
              (data as { status?: string }).status === "SERVING"
                ? ("ok" as const)
                : ("not_ok" as const);
            return { status };
          }),
      ).pipe(catchError(() => of({ status: "not_ok" as const }))),
    ),
    distinctUntilChanged((prev, curr) => prev.status === curr.status),
    shareReplay(1),
  );

  return {
    requestTokens(
      address: WalletAddress,
      captchaToken: string,
      amount: string,
    ): Promise<DripResponse> {
      const request = {
        recipientAddress: address,
        amount: BigInt(amount),
      };
      return fetch(`${url}/drips`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Captcha-Token": captchaToken,
        },
        body: JSON.stringify(dripRequestCodec.encode(request)),
      })
        .catch((error: unknown) =>
          Promise.reject(
            new ClientError("error", `Could not reach the faucet: ${describeError(error)}`),
          ),
        )
        .then(parseJSON)
        .then(parseDripResponse)
        .then((drip: DripResponse) => pollForResponse(drip?.dripId));
    },
    healthStatus$,
  };
};
