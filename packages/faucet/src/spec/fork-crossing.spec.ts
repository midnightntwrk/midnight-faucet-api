import pino from "pino";
import { firstValueFrom, Subject, toArray } from "rxjs";
import { describe, expect, it } from "vitest";

import { calculateFaucetState, getFaucetState, type WalletState } from "../FaucetImpl.js";
import { type FaucetWallet } from "../WalletFactory.js";

const progress = { isCompleteWithin: () => true, highestTransactionId: 0n, appliedId: 0n };
// Shared between states, as the wallets share them when nothing about the coins has changed.
const coins = { availableCoins: [], totalCoins: [], pendingCoins: [] };

type Versions = { shielded: bigint; unshielded: bigint; dust: bigint };

const stateAt = ({ shielded, unshielded, dust }: Versions): WalletState =>
  // Type cast required because: wallet states are SDK classes over ledger objects, and only these members are read.
  ({
    shielded: { ...coins, balances: {}, progress, protocolVersion: shielded },
    unshielded: { ...coins, balances: {}, progress, protocolVersion: unshielded },
    dust: { ...coins, balance: () => 0n, progress, protocolVersion: dust },
  }) as unknown as WalletState;

const onV9: Versions = { shielded: 2_001_100n, unshielded: 2_001_100n, dust: 2_001_100n };
const onV10: Versions = { shielded: 3_000_000n, unshielded: 3_000_000n, dust: 3_000_000n };

describe("FaucetState.isCrossingFork", () => {
  it.each([
    { name: "every wallet is on ledger-v9", versions: onV9, expected: false },
    { name: "every wallet is on ledger-v10", versions: onV10, expected: false },
    {
      name: "versions differ within one ledger",
      versions: { ...onV9, dust: 2_001_000n },
      expected: false,
    },
    {
      name: "only the unshielded wallet is behind",
      versions: { ...onV10, unshielded: 2_001_100n },
      expected: true,
    },
  ])("is $expected when $name", ({ versions, expected }) => {
    expect(calculateFaucetState(stateAt(versions)).isCrossingFork).toBe(expected);
  });

  it("follows the wallets through a fork that changes no coin", async () => {
    const walletState$ = new Subject<WalletState>();
    // Type cast required because: only `state()` is reached, and the facade is a class with private members.
    const wallet = { state: () => walletState$ } as unknown as FaucetWallet;
    const observed = firstValueFrom(
      getFaucetState(pino({ level: "silent" }), wallet).pipe(toArray()),
    );
    // Longer than the sampling window of `getFaucetState`, so every state is observed.
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

    walletState$.next(stateAt(onV9));
    await settle();
    walletState$.next(stateAt({ ...onV10, unshielded: 2_001_100n }));
    await settle();
    walletState$.next(stateAt(onV10));
    await settle();
    walletState$.complete();

    expect((await observed).map((state) => state.isCrossingFork)).toEqual([false, true, false]);
  });
});
