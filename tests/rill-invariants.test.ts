import { Cl } from "@stacks/transactions";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ONE_SBTC,
  ONE_STX,
  POOL,
  lpBalance,
  lpSupply,
  mintSbtc,
  okUint,
  reserves,
} from "./helpers";

declare const simnet: any;

const accounts = simnet.getAccounts();
const alice = accounts.get("wallet_1")!;
const bob = accounts.get("wallet_2")!;
const carol = accounts.get("wallet_3")!;

const SEED_SBTC = ONE_SBTC;
const SEED_STX = 1000n * ONE_STX;

const addLiquidity = (who: string, sbtc: bigint, stx: bigint, minLp = 0n) =>
  simnet.callPublicFn(POOL, "add-liquidity", [Cl.uint(sbtc), Cl.uint(stx), Cl.uint(minLp)], who);

const swapStxForSbtc = (who: string, amountIn: bigint) =>
  simnet.callPublicFn(POOL, "swap-stx-for-sbtc", [Cl.uint(amountIn), Cl.uint(0)], who);

const swapSbtcForStx = (who: string, amountIn: bigint) =>
  simnet.callPublicFn(POOL, "swap-sbtc-for-stx", [Cl.uint(amountIn), Cl.uint(0)], who);

const k = () => {
  const r = reserves();
  return r.sbtc * r.stx;
};

beforeEach(() => {
  mintSbtc(100n * ONE_SBTC, alice);
  mintSbtc(100n * ONE_SBTC, bob);
  mintSbtc(100n * ONE_SBTC, carol);
  addLiquidity(alice, SEED_SBTC, SEED_STX);
});

describe("constant-product invariant", () => {
  it("k never decreases across a sequence of swaps (fees grow it)", () => {
    let prev = k();
    const trades: Array<["stx" | "sbtc", bigint]> = [
      ["stx", 25n * ONE_STX],
      ["sbtc", ONE_SBTC / 50n],
      ["stx", 5n * ONE_STX],
      ["sbtc", ONE_SBTC / 20n],
      ["stx", 100n * ONE_STX],
    ];
    for (const [dir, amount] of trades) {
      if (dir === "stx") swapStxForSbtc(bob, amount);
      else swapSbtcForStx(bob, amount);
      const next = k();
      expect(next).toBeGreaterThanOrEqual(prev);
      prev = next;
    }
  });

  it("a round-trip swap returns less than was put in (fee is paid twice)", () => {
    const stxIn = 50n * ONE_STX;
    const sbtcOut = okUint(swapStxForSbtc(bob, stxIn).result);
    const stxBack = okUint(swapSbtcForStx(bob, sbtcOut).result);
    expect(stxBack).toBeLessThan(stxIn);
  });
});

describe("LP accounting & conservation", () => {
  it("total reserves are fully backed by outstanding LP shares after many actions", () => {
    addLiquidity(bob, SEED_SBTC * 2n, SEED_STX * 2n);
    swapStxForSbtc(carol, 40n * ONE_STX);
    swapSbtcForStx(carol, ONE_SBTC / 25n);
    addLiquidity(carol, SEED_SBTC, SEED_STX);

    const supply = lpSupply();
    const pool = `${simnet.deployer}.${POOL}`;
    const totalHeld =
      lpBalance(alice) + lpBalance(bob) + lpBalance(carol) + lpBalance(pool);
    // Every share is accounted for: providers + the permanent locked minimum.
    expect(totalHeld).toBe(supply);
  });

  it("a sole provider can withdraw approximately what they deposited (minus the lock)", () => {
    // Fresh pool state already seeded by alice in beforeEach; no swaps => no fees.
    const lp = lpBalance(alice);
    const res = simnet.callPublicFn(
      POOL,
      "remove-liquidity",
      [Cl.uint(lp), Cl.uint(0), Cl.uint(0)],
      alice,
    );
    const got = res.result.value.value as Record<string, any>;
    // Alice gets back essentially all reserves except the tiny locked minimum slice.
    expect(got.sbtc.value).toBeGreaterThan((SEED_SBTC * 999n) / 1000n);
    expect(got.stx.value).toBeGreaterThan((SEED_STX * 999n) / 1000n);
  });

  it("LP shares are transferable and the recipient can redeem them", () => {
    const half = lpBalance(alice) / 2n;
    const xfer = simnet.callPublicFn(
      POOL,
      "transfer-lp",
      [Cl.uint(half), Cl.principal(bob)],
      alice,
    );
    expect(xfer.result).toBeOk(Cl.bool(true));
    expect(lpBalance(bob)).toBe(half);

    const redeem = simnet.callPublicFn(
      POOL,
      "remove-liquidity",
      [Cl.uint(half), Cl.uint(0), Cl.uint(0)],
      bob,
    );
    expect(redeem.result.type).toBe("ok");
    expect(lpBalance(bob)).toBe(0n);
  });
});
