import { Cl } from "@stacks/transactions";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ERR_INSUFFICIENT_LIQUIDITY_MINTED,
  ERR_INSUFFICIENT_LP_BALANCE,
  ERR_SLIPPAGE,
  ERR_ZERO_AMOUNT,
  ONE_SBTC,
  ONE_STX,
  POOL,
  lpBalance,
  lpSupply,
  mintSbtc,
  okUint,
  quoteSbtcForStx,
  quoteStxForSbtc,
  reserves,
  sbtcBalance,
} from "./helpers";

declare const simnet: any;

const accounts = simnet.getAccounts();
const alice = accounts.get("wallet_1")!;
const bob = accounts.get("wallet_2")!;

const MINIMUM_LIQUIDITY = 1000n;

// Seed amounts that fix the opening price at 1 sBTC = 1000 STX.
const SEED_SBTC = ONE_SBTC; // 1 sBTC
const SEED_STX = 1000n * ONE_STX; // 1000 STX

const addLiquidity = (who: string, sbtc: bigint, stx: bigint, minLp = 0n) =>
  simnet.callPublicFn(
    POOL,
    "add-liquidity",
    [Cl.uint(sbtc), Cl.uint(stx), Cl.uint(minLp)],
    who,
  );

const removeLiquidity = (who: string, lp: bigint, minSbtc = 0n, minStx = 0n) =>
  simnet.callPublicFn(
    POOL,
    "remove-liquidity",
    [Cl.uint(lp), Cl.uint(minSbtc), Cl.uint(minStx)],
    who,
  );

const swapStxForSbtc = (who: string, amountIn: bigint, minOut = 0n) =>
  simnet.callPublicFn(POOL, "swap-stx-for-sbtc", [Cl.uint(amountIn), Cl.uint(minOut)], who);

const swapSbtcForStx = (who: string, amountIn: bigint, minOut = 0n) =>
  simnet.callPublicFn(POOL, "swap-sbtc-for-stx", [Cl.uint(amountIn), Cl.uint(minOut)], who);

beforeEach(() => {
  // Fund both traders with sBTC; STX comes pre-funded with every simnet wallet.
  mintSbtc(10n * ONE_SBTC, alice);
  mintSbtc(10n * ONE_SBTC, bob);
});

describe("add-liquidity", () => {
  it("first provider seeds the pool and mints STX-amount minus the locked minimum", () => {
    const res = addLiquidity(alice, SEED_SBTC, SEED_STX);
    expect(res.result).toBeOk(Cl.uint(SEED_STX - MINIMUM_LIQUIDITY));

    // Reserves reflect exactly what was deposited.
    expect(reserves()).toEqual({ sbtc: SEED_SBTC, stx: SEED_STX });
    // Alice holds her shares; the minimum is permanently locked in the contract.
    expect(lpBalance(alice)).toBe(SEED_STX - MINIMUM_LIQUIDITY);
    expect(lpSupply()).toBe(SEED_STX);
    expect(lpBalance(`${simnet.deployer}.${POOL}`)).toBe(MINIMUM_LIQUIDITY);
  });

  it("rejects a zero deposit", () => {
    expect(addLiquidity(alice, 0n, SEED_STX).result).toBeErr(Cl.uint(ERR_ZERO_AMOUNT));
    expect(addLiquidity(alice, SEED_SBTC, 0n).result).toBeErr(Cl.uint(ERR_ZERO_AMOUNT));
  });

  it("rejects a first deposit below the minimum liquidity floor", () => {
    expect(addLiquidity(alice, SEED_SBTC, MINIMUM_LIQUIDITY).result).toBeErr(
      Cl.uint(ERR_INSUFFICIENT_LIQUIDITY_MINTED),
    );
  });

  it("mints proportional shares to a second provider matching the ratio", () => {
    addLiquidity(alice, SEED_SBTC, SEED_STX); // supply = SEED_STX
    // Bob adds the same ratio (0.5 sBTC : 500 STX) -> half of current reserves.
    const res = addLiquidity(bob, SEED_SBTC / 2n, SEED_STX / 2n);
    // shares = min(dSbtc*supply/rs, dStx*supply/rt) = SEED_STX/2
    expect(res.result).toBeOk(Cl.uint(SEED_STX / 2n));
    expect(lpBalance(bob)).toBe(SEED_STX / 2n);
    expect(reserves()).toEqual({
      sbtc: SEED_SBTC + SEED_SBTC / 2n,
      stx: SEED_STX + SEED_STX / 2n,
    });
  });

  it("only pulls in the ratio-matched amounts when a deposit is lopsided", () => {
    addLiquidity(alice, SEED_SBTC, SEED_STX);
    const bobSbtcBefore = sbtcBalance(bob);
    // Bob offers correct STX but way too much sBTC; the pool takes only its share.
    addLiquidity(bob, SEED_SBTC, SEED_STX / 2n); // STX side is the binding constraint
    // STX side binds: shares = SEED_STX/2, so only 0.5 sBTC is actually pulled.
    expect(reserves()).toEqual({
      sbtc: SEED_SBTC + SEED_SBTC / 2n,
      stx: SEED_STX + SEED_STX / 2n,
    });
    expect(bobSbtcBefore - sbtcBalance(bob)).toBe(SEED_SBTC / 2n);
  });

  it("honours the min-liquidity slippage floor", () => {
    addLiquidity(alice, SEED_SBTC, SEED_STX);
    const res = addLiquidity(bob, SEED_SBTC / 2n, SEED_STX / 2n, SEED_STX); // demand too much
    expect(res.result).toBeErr(Cl.uint(ERR_SLIPPAGE));
  });
});

describe("swaps", () => {
  beforeEach(() => {
    addLiquidity(alice, SEED_SBTC, SEED_STX);
  });

  it("swaps STX for sBTC at the quoted amount and moves reserves", () => {
    const amountIn = 10n * ONE_STX;
    const expectedOut = quoteStxForSbtc(amountIn);
    expect(expectedOut).toBeGreaterThan(0n);

    const before = reserves();
    const res = swapStxForSbtc(bob, amountIn);
    expect(okUint(res.result)).toBe(expectedOut);

    const after = reserves();
    expect(after.stx).toBe(before.stx + amountIn);
    expect(after.sbtc).toBe(before.sbtc - expectedOut);
  });

  it("swaps sBTC for STX at the quoted amount and moves reserves", () => {
    const amountIn = ONE_SBTC / 100n; // 0.01 sBTC
    const expectedOut = quoteSbtcForStx(amountIn);
    expect(expectedOut).toBeGreaterThan(0n);

    const before = reserves();
    const res = swapSbtcForStx(bob, amountIn);
    expect(okUint(res.result)).toBe(expectedOut);

    const after = reserves();
    expect(after.sbtc).toBe(before.sbtc + amountIn);
    expect(after.stx).toBe(before.stx - expectedOut);
  });

  it("charges the 0.30% fee (output is below the zero-fee spot amount)", () => {
    const amountIn = 10n * ONE_STX;
    const { sbtc: rs, stx: rt } = reserves();
    const zeroFeeOut = (amountIn * rs) / (rt + amountIn); // no-fee constant product
    const actualOut = quoteStxForSbtc(amountIn);
    expect(actualOut).toBeLessThan(zeroFeeOut);
  });

  it("rejects a swap that would return less than min-out", () => {
    const amountIn = 10n * ONE_STX;
    const expectedOut = quoteStxForSbtc(amountIn);
    const res = swapStxForSbtc(bob, amountIn, expectedOut + 1n);
    expect(res.result).toBeErr(Cl.uint(ERR_SLIPPAGE));
  });

  it("rejects a zero-amount swap", () => {
    expect(swapStxForSbtc(bob, 0n).result).toBeErr(Cl.uint(ERR_ZERO_AMOUNT));
    expect(swapSbtcForStx(bob, 0n).result).toBeErr(Cl.uint(ERR_ZERO_AMOUNT));
  });
});

describe("remove-liquidity", () => {
  beforeEach(() => {
    addLiquidity(alice, SEED_SBTC, SEED_STX);
  });

  it("returns the pro-rata slice of both reserves and burns the shares", () => {
    const lp = lpBalance(alice);
    const before = reserves();
    const supplyBefore = lpSupply();

    const sbtcBefore = sbtcBalance(alice);
    const res = removeLiquidity(alice, lp);
    expect(res.result).toBeOk(
      Cl.tuple({
        sbtc: Cl.uint((lp * before.sbtc) / supplyBefore),
        stx: Cl.uint((lp * before.stx) / supplyBefore),
      }),
    );

    // Shares burned; only the locked minimum remains.
    expect(lpBalance(alice)).toBe(0n);
    expect(lpSupply()).toBe(MINIMUM_LIQUIDITY);
    expect(sbtcBalance(alice)).toBeGreaterThan(sbtcBefore);
  });

  it("rejects removing more shares than owned", () => {
    const res = removeLiquidity(bob, 1000n); // bob has none
    expect(res.result).toBeErr(Cl.uint(ERR_INSUFFICIENT_LP_BALANCE));
  });

  it("honours the min-out slippage floors", () => {
    const lp = lpBalance(alice);
    const res = removeLiquidity(alice, lp, SEED_SBTC * 2n, 0n); // demand impossible sBTC
    expect(res.result).toBeErr(Cl.uint(ERR_SLIPPAGE));
  });
});
