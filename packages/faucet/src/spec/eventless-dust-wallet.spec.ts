import { describe, it, expect } from "vitest";
import {
  NetworkId,
  NoOpTransactionHistoryStorage,
  ProtocolVersion,
} from "@midnightntwrk/wallet-sdk-abstractions";
import { firstValueFrom } from "rxjs";

import {
  DustOptions,
  DUST_BACKGROUND_SYNC_INTERVAL_MS,
  eventlessDustWallet,
  type EventlessDustConfiguration,
  FAUCET_FORK_SCHEDULE,
  readableSnapshot,
} from "../WalletFactory.js";

/** A dust configuration whose chain began at `firstVersion`, answered without a network. */
const configurationOn = (firstVersion: bigint): EventlessDustConfiguration => ({
  networkId: NetworkId.NetworkId.Undeployed,
  indexerClientConnection: { indexerHttpUrl: "http://localhost:8088/api/v4/graphql" },
  costParameters: {
    additionalFeeOverhead: DustOptions.additionalFeeOverhead,
    feeBlocksMargin: DustOptions.feeBlocksMargin,
  },
  txHistoryStorage: new NoOpTransactionHistoryStorage(),
  backgroundSyncInterval: DUST_BACKGROUND_SYNC_INTERVAL_MS,
  forks: FAUCET_FORK_SCHEDULE,
  chainVersionProbe: () => Promise.resolve(ProtocolVersion.ProtocolVersion(firstVersion)),
});

const envelopeOf = (serialized: string) =>
  JSON.parse(serialized) as { writtenBy: string; protocolVersion: string };

// What a faucet on wallet-sdk 2.0.1 persisted for dust: ledger-v9 state, stamped with the minimum protocol version.
const LEDGER_V9_DUST_STAMPED_AT_ZERO = JSON.stringify({
  version: "v2",
  writtenBy: "v2",
  publicKey: {
    publicKey: "11886380015789543296729785856017363359697744265386149017101029008360306658047",
  },
  state:
    "6d69646e696768743a647573742d6c6f63616c2d73746174655b76315d3a080004000800007c022000022000000700f2052a012d81302a0000000000000000000000000000",
  protocolVersion: "0",
  networkId: "undeployed",
  offset: "0",
  syncKind: "events",
  pendingDust: [],
});

describe("eventlessDustWallet", () => {
  // A builder reports a missing capability only from `build()`, at runtime, so constructing the class is the check.
  it("builds a complete variant for every ledger version", () => {
    expect(() => eventlessDustWallet(configurationOn(0n))).not.toThrow();
  });

  // The versions are what the live node lines report: 1.0.x, 2.1.x and 3.0.x.
  it.each([
    { ledger: "ledger-v8", firstVersion: 1_000_300n, variant: "v1" },
    { ledger: "ledger-v9", firstVersion: 2_001_100n, variant: "v2" },
    { ledger: "ledger-v10", firstVersion: 3_000_000n, variant: "v3" },
  ])("starts on the $ledger variant on a chain born there", async ({ firstVersion, variant }) => {
    const Dust = eventlessDustWallet(configurationOn(firstVersion));

    const wallet = await Dust.startWithSeed(new Uint8Array(32));
    const { protocolVersion } = await firstValueFrom(wallet.state);
    const snapshot = await wallet.serializeState();

    expect(protocolVersion).toBe(firstVersion);
    expect(envelopeOf(snapshot).writtenBy).toBe(variant);
    // Its own snapshots must survive the guard, or every restart would sync from the seed.
    expect(readableSnapshot(snapshot)).toBe(snapshot);
    await wallet.stop();
  });
});

describe("readableSnapshot", () => {
  it("drops ledger-v9 dust stamped below the v9 fork", () => {
    expect(readableSnapshot(LEDGER_V9_DUST_STAMPED_AT_ZERO)).toBeUndefined();
  });

  it("is needed because the SDK restores that snapshot onto the ledger-v8 variant", async () => {
    const wallet = eventlessDustWallet(configurationOn(2_001_100n)).restore(
      LEDGER_V9_DUST_STAMPED_AT_ZERO,
    );

    expect(envelopeOf(await wallet.serializeState()).writtenBy).toBe("v1");
    await wallet.stop();
  });

  it.each([
    { writtenBy: "v1", protocolVersion: "0" },
    { writtenBy: "v1", protocolVersion: "2001100" },
    { writtenBy: "v2", protocolVersion: "2001100" },
    { writtenBy: "v2", protocolVersion: "3000000" },
    { writtenBy: "v3", protocolVersion: "3000000" },
  ])("keeps a $writtenBy snapshot at version $protocolVersion", (envelope) => {
    const snapshot = JSON.stringify(envelope);

    expect(readableSnapshot(snapshot)).toBe(snapshot);
  });

  it.each([
    { stamped: "v2", writtenBy: "v2", protocolVersion: "1000300" },
    { stamped: "v3", writtenBy: "v3", protocolVersion: "2001100" },
  ])("drops a $stamped snapshot at version $protocolVersion", (envelope) => {
    expect(readableSnapshot(JSON.stringify(envelope))).toBeUndefined();
  });

  it("leaves a snapshot it cannot read for the wallet to refuse", () => {
    expect(readableSnapshot("not json")).toBe("not json");
    expect(readableSnapshot(undefined)).toBeUndefined();
  });
});
