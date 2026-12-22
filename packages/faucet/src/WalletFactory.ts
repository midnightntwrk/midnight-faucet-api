/* eslint-disable @typescript-eslint/no-base-to-string */
import {
  createKeystore,
  PublicKey,
  UnshieldedWallet,
} from "@midnightntwrk/wallet-sdk-unshielded-wallet";
import {
  NetworkId,
  NoOpTransactionHistoryStorage,
  ProtocolVersion,
  SnapshotFormat,
  SnapshotRouting,
} from "@midnightntwrk/wallet-sdk-abstractions";
import { URL } from "node:url";
import pino from "pino";
import * as WalletSeedUtils from "./WalletSeedUtils.js";
import { type ResolvedConfiguration, WalletFacade } from "@midnightntwrk/wallet-sdk-facade";
import { ShieldedWallet } from "@midnightntwrk/wallet-sdk-shielded";
import {
  CustomForkingDustWallet,
  type DefaultDustConfiguration,
  dustVariantConfigurations,
  dustWalletProbes,
  type ForkingDustWalletClass,
} from "@midnightntwrk/wallet-sdk-dust-wallet";
import {
  type SyncService as DustV1SyncService,
  V1Builder as DustV1Builder,
} from "@midnightntwrk/wallet-sdk-dust-wallet/v1";
import {
  type DefaultV2Configuration,
  type Migration as DustV2Migration,
  SyncService as DustV2SyncService,
  V2Builder as DustV2Builder,
  type V2Variant,
} from "@midnightntwrk/wallet-sdk-dust-wallet/v2";
import {
  type DefaultV3Configuration,
  Migration as DustV3Migration,
  SyncService as DustV3SyncService,
  V3Builder as DustV3Builder,
  type V3Variant,
} from "@midnightntwrk/wallet-sdk-dust-wallet/v3";
import { type VariantBuilder } from "@midnightntwrk/wallet-sdk-runtime/abstractions";
import type * as ledgerV9 from "@midnightntwrk/ledger-v9";
import type * as ledgerV10 from "@midnightntwrk/ledger-v10";
import { pipe, Resource, Task } from "@midnightntwrk/faucet-utils";

export const DustOptions = {
  additionalFeeOverhead: 300_000_000_000_000n,
  feeBlocksMargin: 5,
};

/**
 * Where each ledger version begins on the chains the faucet serves: ledger-v9 from `2000000`, ledger-v10 from `3000000`.
 *
 * The facade and all three wallets share this one schedule. Each wallet registers a variant per ledger version and is
 * handed over at the boundaries, so one build serves a chain on any of them and follows it through a fork.
 */
export const FAUCET_FORK_SCHEDULE: ProtocolVersion.ForkSchedule =
  ProtocolVersion.NativeForkSchedule;

/**
 * How long the eventless dust sync waits between passes.
 *
 * Event replay rides a subscription that never completes, so it needs no such number. The projections path
 * synchronizes in finite passes instead and has to be told how often to run one. A pass with nothing to do costs a
 * single block query, so this trades idle indexer traffic against how far behind the tip dust balances may lag
 * when a drip is priced.
 */
export const DUST_BACKGROUND_SYNC_INTERVAL_MS = 5_000;

/** What {@link eventlessDustWallet} is built from: the package's own configuration and the interval between passes. */
export type EventlessDustConfiguration = DefaultDustConfiguration & {
  backgroundSyncInterval: number;
};

/**
 * The ledger-v9 dust variant, syncing from projections.
 *
 * `withSync` drops the seed-to-key derivation, because it is typed against the sync service being replaced, so it is
 * restated. A builder missing it is only refused by `build()`, at runtime.
 */
export const eventlessDustV2Builder = (
  migration: () => DustV2Migration.StateMigration<DustV2Migration.PreviousLedgerWallet>,
): VariantBuilder.VariantBuilder<
  V2Variant<
    string,
    DustV2SyncService.DustProjectionsUpdate,
    ledgerV9.FinalizedTransaction,
    ledgerV9.DustSecretKey,
    DustV2Migration.PreviousLedgerWallet
  >,
  DefaultV2Configuration & DustV2SyncService.DefaultSyncConfiguration
> =>
  new DustV2Builder()
    .withDefaults()
    .withSync(
      DustV2SyncService.makeEventLessSyncService,
      DustV2SyncService.makeEventLessSyncCapability,
    )
    .withStartAuxDefaults()
    .withMigration(migration);

/** The ledger-v10 twin of {@link eventlessDustV2Builder}. */
export const eventlessDustV3Builder = (): VariantBuilder.VariantBuilder<
  V3Variant<
    string,
    DustV3SyncService.DustProjectionsUpdate,
    ledgerV10.FinalizedTransaction,
    ledgerV10.DustSecretKey,
    DustV3Migration.PreviousLedgerWallet
  >,
  DefaultV3Configuration & DustV3SyncService.DefaultSyncConfiguration
> =>
  new DustV3Builder()
    .withDefaults()
    .withSync(
      DustV3SyncService.makeEventLessSyncService,
      DustV3SyncService.makeEventLessSyncCapability,
    )
    .withStartAuxDefaults()
    .withMigration(() => DustV3Migration.makeCrossLedgerMigration());

/**
 * The dust wallet the faucet runs: the SDK's own, with projections-based ("eventless") sync in place of a replay of the
 * indexer's dust event log wherever the ledger supports it.
 *
 * Ledger-v8 does not, so that variant keeps event replay. The probes let a fresh start skip it on a chain past the v9
 * fork: with `skipLedgerV8DustHistory` the wallet begins where the dust timeline reaches ledger-v9.
 */
export const eventlessDustWallet = (
  configuration: EventlessDustConfiguration,
): ForkingDustWalletClass<{
  v1: DustV1SyncService.WalletSyncUpdate;
  v2: DustV2SyncService.DustProjectionsUpdate;
  v3: DustV3SyncService.DustProjectionsUpdate;
}> => {
  const { v1, v2, v3, migration } = dustVariantConfigurations(configuration);
  return CustomForkingDustWallet(
    { ...configuration, ...dustWalletProbes(configuration) },
    {
      v1: { builder: new DustV1Builder().withDefaults(), configuration: v1 },
      v2: { builder: eventlessDustV2Builder(migration), configuration: v2 },
      v3: { builder: eventlessDustV3Builder(), configuration: v3 },
    },
  );
};

const WRITER_LEDGER_STARTS_AT: Readonly<
  Record<SnapshotFormat.SnapshotWriter, ProtocolVersion.ProtocolVersion>
> = {
  v1: ProtocolVersion.MinSupportedVersion,
  v2: FAUCET_FORK_SCHEDULE.v9,
  v3: FAUCET_FORK_SCHEDULE.v10,
};

/**
 * Drops a snapshot stamped with a protocol version older than the ledger that wrote it.
 *
 * Single-variant wallets, which faucet releases up to 1.2.2 ran for dust and unshielded, stamp the minimum version
 * whatever chain they follow. The SDK routes by that stamp, so it would hand ledger-v9 state to the ledger-v8 reader.
 */
export const readableSnapshot = (serialized: string | undefined): string | undefined => {
  if (serialized === undefined) return undefined;
  const { protocolVersion, writer } = SnapshotRouting.readEnvelope(serialized);
  const isStampedBelowItsWriter =
    protocolVersion._tag === "Some" &&
    writer._tag === "Some" &&
    protocolVersion.value < WRITER_LEDGER_STARTS_AT[writer.value];
  return isStampedBelowItsWriter ? undefined : serialized;
};

export type FaucetWallet = WalletFacade;

export type WalletFactory<WalletConfig> = (walletConfig: WalletConfig) => {
  fromSeed: (seed: Buffer) => Resource<FaucetWallet>;
  fromSerializedState: (
    seed: Buffer,
    serializedState: {
      shielded: string | undefined;
      unshielded: string | undefined;
      dust: string | undefined;
    },
  ) => Resource<FaucetWallet>;
};

export type WalletURLs = {
  nodeURL: URL;
  indexerURL: URL;
  indexerSubscriptionURL: URL;
  provingServerURL: URL;
  /** The proof server for ledger-v9 transactions, when `provingServerURL` serves a later ledger. */
  provingServerV9URL?: URL;
};

export const doCheck = (name: string, healthcheckURL: URL) => (logger: pino.Logger) => {
  logger.debug({ healthcheckURL }, `Pinging ${name}`);
  return fetch(healthcheckURL).then((response) => {
    if (!response.ok) {
      throw new Error(
        `Healthcheck from ${name} (${healthcheckURL.toString()}) failed with status ${
          response.status
        }`,
      );
    } else {
      return response;
    }
  });
};

export const checkNode = (nodeURL: URL) => async (logger: pino.Logger) => {
  logger.debug({ url: nodeURL }, "Pinging node");
  const httpUrl = new URL(nodeURL);
  const healthUrl = new URL("/health", httpUrl);

  healthUrl.protocol = httpUrl.protocol.startsWith("wss") ? "https" : "http";

  const response = await fetch(healthUrl);

  if (!response.ok) {
    throw new Error(`Node healthcheck failed with status ${response.status}`);
  }

  const body = (await response.json()) as { isSyncing?: boolean; shouldHavePeers?: boolean };

  if (!httpUrl.protocol.startsWith("wss")) {
    return response;
  }

  if (body.shouldHavePeers !== true && body.isSyncing === false) {
    throw new Error("Node is not syncing and should have peers");
  }

  return response;
};

export const checkIndexer = (indexerURL: URL) => {
  const httpUrl = new URL(indexerURL);
  const healthUrl = new URL("/health", httpUrl);
  if (!healthUrl.protocol.startsWith("wss")) {
    // When running locally (non-wss), return a no-op checker that assumes the indexer is ready.
    // This avoids callers having to guard for undefined and allows local dev to proceed.
    // eslint-disable-next-line @typescript-eslint/require-await
    return async (logger: pino.Logger) => {
      logger.debug(
        { url: indexerURL },
        "Skipping indexer healthcheck (non-wss) — assuming ready for local dev",
      );
      return new Response(null, { status: 200 });
    };
  }

  return doCheck("indexer", new URL("/ready", indexerURL));
};

export const checkProofServer = (proofServerURL: URL) => async (logger: pino.Logger) => {
  logger.debug({ url: proofServerURL }, "Pinging proof server");
  const response = await fetch(new URL("/health", proofServerURL));
  if (!response.ok) {
    throw new Error(`Proof server healthcheck failed with status ${response.status}`);
  }
  const body = (await response.json()) as { status?: string };
  if (body.status !== "ok") {
    throw new Error(`Proof server status is not ok: ${body.status}`);
  }
  return response;
};

export type CompositeSerializedState = {
  shielded: string | undefined;
  unshielded: string | undefined;
  dust: string | undefined;
};

export type StandardWalletConfig = {
  urls: WalletURLs;
  logLevel?: string;
  networkId: NetworkId.NetworkId;
};

/**
 * The proof server for each ledger version. A proof server image proves for one ledger only, so following a chain
 * through a fork takes one either side; with a single URL it serves every ledger version.
 */
export const proversFor = ({
  provingServerURL,
  provingServerV9URL,
}: WalletURLs): NonNullable<ResolvedConfiguration["provers"]> => ({
  v8: { kind: "server", url: provingServerURL },
  v9: { kind: "server", url: provingServerV9URL ?? provingServerURL },
  v10: { kind: "server", url: provingServerURL },
});

const buildWalletFacade = async (
  { urls, networkId }: StandardWalletConfig,
  shieldedSeed: Uint8Array,
  unshieldedSeed: Uint8Array,
  dustSeed: Uint8Array,
  serializedState?: CompositeSerializedState,
  logger?: pino.Logger,
): Promise<WalletFacade> => {
  const config: ResolvedConfiguration & EventlessDustConfiguration = {
    indexerClientConnection: {
      indexerHttpUrl: urls.indexerURL.toString(),
      indexerWsUrl: urls.indexerSubscriptionURL.toString(),
    },
    batchUpdates: {
      size: 600,
      timeout: 1000,
    },
    provers: proversFor(urls),
    relayURL: urls.nodeURL,
    networkId,
    costParameters: {
      additionalFeeOverhead: DustOptions.additionalFeeOverhead,
      feeBlocksMargin: DustOptions.feeBlocksMargin,
    },
    txHistoryStorage: new NoOpTransactionHistoryStorage(),
    backgroundSyncInterval: DUST_BACKGROUND_SYNC_INTERVAL_MS,
    skipLedgerV8DustHistory: true,
    forks: FAUCET_FORK_SCHEDULE,
  };

  const unshieldedKeystore = createKeystore({ kind: "schnorr", secret: unshieldedSeed }, networkId);

  // `restore` is synchronous; a fresh start is not, because choosing a variant means asking the chain which ledger its
  // history begins on. Neither begins synchronization — the facade's `start` does that.
  const startWallet = async <TWallet>(
    name: keyof CompositeSerializedState,
    restore: (snapshot: string) => TWallet,
    startFresh: () => Promise<TWallet>,
  ): Promise<TWallet> => {
    const snapshot = readableSnapshot(serializedState?.[name]);
    const wallet = snapshot ? restore(snapshot) : await startFresh();
    logger?.info(`Started ${name} wallet from ${snapshot ? "serialized state" : "seed"}`);
    return wallet;
  };

  return WalletFacade.init({
    configuration: config,
    shielded: (resolved) => {
      const Shielded = ShieldedWallet(resolved);
      return startWallet(
        "shielded",
        (snapshot) => Shielded.restore(snapshot),
        () => Shielded.startWithSeed(shieldedSeed),
      );
    },
    unshielded: (resolved) => {
      const Unshielded = UnshieldedWallet(resolved);
      return startWallet(
        "unshielded",
        (snapshot) => Unshielded.restore(snapshot),
        () => Unshielded.startWithPublicKey(PublicKey.fromKeyStore(unshieldedKeystore)),
      );
    },
    dust: (resolved) => {
      const Dust = eventlessDustWallet(resolved);
      return startWallet(
        "dust",
        (snapshot) => Dust.restore(snapshot),
        () => Dust.startWithSeed(dustSeed),
      );
    },
  });
};

export const isCorruptedStateError = (error: unknown): boolean => {
  if (error && typeof error === "object") {
    const err = error as Record<string, unknown>;
    if (err._tag === "Wallet.Other" && err.cause instanceof Error) {
      return err.cause.message.includes("inserted non-linearly");
    }
  }
  return false;
};

export const WalletFactory = (
  { urls, networkId }: StandardWalletConfig,
  logger: pino.Logger,
  onSyncError?: (error: unknown) => void,
) => ({
  fromSeed: (seed: Buffer): Resource<FaucetWallet> => {
    const shieldedSeed = WalletSeedUtils.getShieldedSeed(seed);
    const unshieldedSeed = WalletSeedUtils.getUnshieldedSeed(seed);
    const dustSeed = WalletSeedUtils.getDustSeed(seed);

    return Resource.make(
      pipe(
        Task.lift(() =>
          buildWalletFacade(
            { urls, networkId },
            shieldedSeed,
            unshieldedSeed,
            dustSeed,
            undefined,
            logger,
          ),
        ),
        Task.flatMapPromise(async (wallet: FaucetWallet) => {
          try {
            await wallet.start({
              shielded: shieldedSeed,
              unshielded: unshieldedSeed,
              dust: dustSeed,
            });
            return wallet;
          } catch (error: unknown) {
            let errorInfo: unknown = error;

            if (error && typeof error === "object") {
              const err = error as Record<string, unknown>;
              // Handle Effect library errors with _tag
              if (
                err._tag === "Wallet.Sync" ||
                err._tag === "Wallet.Error" ||
                err._tag === "Wallet.Other"
              ) {
                errorInfo = {
                  tag: err._tag,
                  message: err.message || String(err),
                  cause: err.cause,
                };
              } else if (error instanceof Error) {
                errorInfo = {
                  message: error.message,
                  name: error.name,
                  stack: error.stack,
                };
              } else if ("code" in err || "reason" in err) {
                // Handle WebSocket/EventSource close/error events
                errorInfo = {
                  type: err.type,
                  code: err.code,
                  reason: err.reason,
                  wasClean: err.wasClean,
                };
              }
            }

            logger.error({ errorInfo }, "Wallet failed to start");
            if (isCorruptedStateError(error)) onSyncError?.(error);
            throw error;
          }
        }),
      ),
      (wallet: FaucetWallet) => Task.lift(() => wallet.stop()),
    );
  },
  fromSerializedState: (
    seed: Buffer,
    serializedState: CompositeSerializedState,
  ): Resource<FaucetWallet> => {
    const shieldedSeed = WalletSeedUtils.getShieldedSeed(seed);
    const unshieldedSeed = WalletSeedUtils.getUnshieldedSeed(seed);
    const dustSeed = WalletSeedUtils.getDustSeed(seed);
    return Resource.make(
      pipe(
        Task.lift(() =>
          buildWalletFacade(
            { urls, networkId },
            shieldedSeed,
            unshieldedSeed,
            dustSeed,
            serializedState,
            logger,
          ).catch((error: unknown) => {
            // A snapshot these wallets cannot read is an ordinary thing to meet, not a bug: it may come from a newer
            // SDK, or from storage that was damaged. Syncing from the seed is slow but correct, and the alternative is
            // a start that throws before there is a wallet for the stuck-sync detector to recover.

            // The reason is spelled out rather than logged as `{ error }`: the SDK raises Effect tagged errors,
            // whose own properties are non-enumerable, so pino renders them as `{}` and the cause is lost.
            logger.warn(
              { reason: error instanceof Error ? error.message : String(error) },
              "Could not restore the wallet from its snapshot — falling back to a sync from seed",
            );
            return buildWalletFacade(
              { urls, networkId },
              shieldedSeed,
              unshieldedSeed,
              dustSeed,
              undefined,
              logger,
            );
          }),
        ),
        Task.flatMapPromise(async (wallet: FaucetWallet) => {
          logger.debug("Starting faucet from Serialized state");
          try {
            await wallet.start({
              shielded: shieldedSeed,
              unshielded: unshieldedSeed,
              dust: dustSeed,
            });
            return wallet;
          } catch (error: unknown) {
            let errorInfo: unknown = error;

            if (error && typeof error === "object") {
              const err = error as Record<string, unknown>;
              if (
                err._tag === "Wallet.Sync" ||
                err._tag === "Wallet.Error" ||
                err._tag === "Wallet.Other"
              ) {
                errorInfo = {
                  tag: err._tag,
                  message: err.message || String(err),
                  cause: err.cause,
                };
              } else if (error instanceof Error) {
                errorInfo = {
                  message: error.message,
                  name: error.name,
                  stack: error.stack,
                };
              } else if ("code" in err || "reason" in err) {
                errorInfo = {
                  type: err.type,
                  code: err.code,
                  reason: err.reason,
                  wasClean: err.wasClean,
                };
              }
            }

            logger.error({ errorInfo }, "Wallet failed to start");
            if (isCorruptedStateError(error)) onSyncError?.(error);
            throw error;
          }
        }),
      ),
      (wallet: FaucetWallet) => Task.lift(() => wallet.stop()),
    );
  },
});
