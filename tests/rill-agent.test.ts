import { Cl } from "@stacks/transactions";
import { beforeEach, describe, expect, it } from "vitest";
import {
  AGENT,
  ERR_AGENT_BAD_PARAM,
  ERR_AGENT_EXCEEDS_BUDGET,
  ERR_AGENT_EXCEEDS_PER_TRADE,
  ERR_AGENT_INSUFFICIENT_BALANCE,
  ERR_AGENT_MANDATE_EXPIRED,
  ERR_AGENT_MANDATE_INACTIVE,
  ERR_AGENT_NOT_AGENT,
  ERR_AGENT_NO_MANDATE,
  ERR_AGENT_ZERO_AMOUNT,
  ONE_SBTC,
  ONE_STX,
  POOL,
  agentSbtc,
  agentStx,
  mandateLive,
  mintSbtc,
  okUint,
  quoteSbtcForStx,
  quoteStxForSbtc,
  reserves,
} from "./helpers";

declare const simnet: any;

const accounts = simnet.getAccounts();
const lp = accounts.get("wallet_1")!; // seeds the pool with liquidity
const owner = accounts.get("wallet_2")!; // delegates trading to an agent
const agent = accounts.get("wallet_3")!; // the authorized agent / bot
const stranger = accounts.get("wallet_4")!; // an unauthorized principal

// Opening price: 1 sBTC = 1000 STX.
const SEED_SBTC = 10n * ONE_SBTC;
const SEED_STX = 10_000n * ONE_STX;

// Owner's escrow.
const ESCROW_SBTC = 1n * ONE_SBTC;
const ESCROW_STX = 1_000n * ONE_STX;

// Default mandate guardrails.
const MAX_SBTC_PER_TRADE = ONE_SBTC / 2n; // 0.5 sBTC
const MAX_STX_PER_TRADE = 500n * ONE_STX; // 500 STX
const SBTC_CAP = 1n * ONE_SBTC; // lifetime budget
const STX_CAP = 1_000n * ONE_STX;
const SLIPPAGE_BPS = 500n; // 5%
const DURATION = 1_000n;

const depositSbtc = (who: string, amt: bigint) =>
  simnet.callPublicFn(AGENT, "deposit-sbtc", [Cl.uint(amt)], who);
const depositStx = (who: string, amt: bigint) =>
  simnet.callPublicFn(AGENT, "deposit-stx", [Cl.uint(amt)], who);
const withdrawSbtc = (who: string, amt: bigint) =>
  simnet.callPublicFn(AGENT, "withdraw-sbtc", [Cl.uint(amt)], who);
const withdrawStx = (who: string, amt: bigint) =>
  simnet.callPublicFn(AGENT, "withdraw-stx", [Cl.uint(amt)], who);

const setMandate = (
  ownerAddr: string,
  agentAddr: string,
  maxSbtc = MAX_SBTC_PER_TRADE,
  maxStx = MAX_STX_PER_TRADE,
  sbtcCap = SBTC_CAP,
  stxCap = STX_CAP,
  slip = SLIPPAGE_BPS,
  duration = DURATION,
) =>
  simnet.callPublicFn(
    AGENT,
    "set-mandate",
    [
      Cl.principal(agentAddr),
      Cl.uint(maxSbtc),
      Cl.uint(maxStx),
      Cl.uint(sbtcCap),
      Cl.uint(stxCap),
      Cl.uint(slip),
      Cl.uint(duration),
    ],
    ownerAddr,
  );
const revokeMandate = (ownerAddr: string) =>
  simnet.callPublicFn(AGENT, "revoke-mandate", [], ownerAddr);

const agentSwapSbtcForStx = (caller: string, ownerAddr: string, amt: bigint) =>
  simnet.callPublicFn(AGENT, "agent-swap-sbtc-for-stx", [Cl.principal(ownerAddr), Cl.uint(amt)], caller);
const agentSwapStxForSbtc = (caller: string, ownerAddr: string, amt: bigint) =>
  simnet.callPublicFn(AGENT, "agent-swap-stx-for-sbtc", [Cl.principal(ownerAddr), Cl.uint(amt)], caller);

beforeEach(() => {
  // Seed the pool so the agent has somewhere to trade.
  mintSbtc(SEED_SBTC, lp);
  simnet.callPublicFn(POOL, "add-liquidity", [Cl.uint(SEED_SBTC), Cl.uint(SEED_STX), Cl.uint(0n)], lp);
  // Fund the owner with sBTC and load both sides of escrow.
  mintSbtc(5n * ONE_SBTC, owner);
  depositSbtc(owner, ESCROW_SBTC);
  depositStx(owner, ESCROW_STX);
});

describe("escrow", () => {
  it("credits deposits and lets the owner withdraw", () => {
    expect(agentSbtc(owner)).toBe(ESCROW_SBTC);
    expect(agentStx(owner)).toBe(ESCROW_STX);

    expect(withdrawSbtc(owner, ONE_SBTC / 2n).result).toBeOk(Cl.bool(true));
    expect(agentSbtc(owner)).toBe(ESCROW_SBTC - ONE_SBTC / 2n);

    expect(withdrawStx(owner, 100n * ONE_STX).result).toBeOk(Cl.bool(true));
    expect(agentStx(owner)).toBe(ESCROW_STX - 100n * ONE_STX);
  });

  it("rejects over-withdrawal and zero amounts", () => {
    expect(withdrawSbtc(owner, ESCROW_SBTC + 1n).result).toBeErr(Cl.uint(ERR_AGENT_INSUFFICIENT_BALANCE));
    expect(depositSbtc(owner, 0n).result).toBeErr(Cl.uint(ERR_AGENT_ZERO_AMOUNT));
    expect(withdrawStx(owner, 0n).result).toBeErr(Cl.uint(ERR_AGENT_ZERO_AMOUNT));
  });
});

describe("mandate lifecycle", () => {
  it("activates and reports a live mandate", () => {
    expect(mandateLive(owner)).toBe(false);
    expect(setMandate(owner, agent).result).toBeOk(Cl.bool(true));
    expect(mandateLive(owner)).toBe(true);
  });

  it("can be revoked by the owner", () => {
    setMandate(owner, agent);
    expect(revokeMandate(owner).result).toBeOk(Cl.bool(true));
    expect(mandateLive(owner)).toBe(false);
  });

  it("rejects invalid parameters", () => {
    expect(setMandate(owner, agent, MAX_SBTC_PER_TRADE, MAX_STX_PER_TRADE, SBTC_CAP, STX_CAP, 10_001n).result).toBeErr(
      Cl.uint(ERR_AGENT_BAD_PARAM),
    );
    expect(
      setMandate(owner, agent, MAX_SBTC_PER_TRADE, MAX_STX_PER_TRADE, SBTC_CAP, STX_CAP, SLIPPAGE_BPS, 0n).result,
    ).toBeErr(Cl.uint(ERR_AGENT_BAD_PARAM));
  });

  it("rejects revoke with no mandate", () => {
    expect(revokeMandate(stranger).result).toBeErr(Cl.uint(ERR_AGENT_NO_MANDATE));
  });
});

describe("agent-executed swaps", () => {
  beforeEach(() => setMandate(owner, agent));

  it("lets the authorized agent swap sBTC -> STX and credits the owner", () => {
    const amountIn = ONE_SBTC / 10n; // 0.1 sBTC, within per-trade + budget
    const expectedOut = quoteSbtcForStx(amountIn);
    expect(expectedOut).toBeGreaterThan(0n);

    const sbtcBefore = agentSbtc(owner);
    const stxBefore = agentStx(owner);
    const res = agentSwapSbtcForStx(agent, owner, amountIn);

    expect(okUint(res.result)).toBe(expectedOut);
    expect(agentSbtc(owner)).toBe(sbtcBefore - amountIn); // owner's sBTC spent
    expect(agentStx(owner)).toBe(stxBefore + expectedOut); // STX credited back
    // The agent principal never holds any escrow.
    expect(agentSbtc(agent)).toBe(0n);
    expect(agentStx(agent)).toBe(0n);
  });

  it("lets the agent swap STX -> sBTC", () => {
    const amountIn = 100n * ONE_STX;
    const expectedOut = quoteStxForSbtc(amountIn);
    expect(expectedOut).toBeGreaterThan(0n);

    const sbtcBefore = agentSbtc(owner);
    const stxBefore = agentStx(owner);
    const res = agentSwapStxForSbtc(agent, owner, amountIn);

    expect(okUint(res.result)).toBe(expectedOut);
    expect(agentStx(owner)).toBe(stxBefore - amountIn);
    expect(agentSbtc(owner)).toBe(sbtcBefore + expectedOut);
  });

  it("moves the pool reserves, settling the trade on rill-pool", () => {
    const before = reserves();
    const amountIn = ONE_SBTC / 10n;
    const expectedOut = quoteSbtcForStx(amountIn);
    agentSwapSbtcForStx(agent, owner, amountIn);
    const after = reserves();
    expect(after.sbtc).toBe(before.sbtc + amountIn);
    expect(after.stx).toBe(before.stx - expectedOut);
  });

  it("rejects a swap from anyone who is not the authorized agent", () => {
    expect(agentSwapSbtcForStx(stranger, owner, ONE_SBTC / 10n).result).toBeErr(Cl.uint(ERR_AGENT_NOT_AGENT));
    // Even the owner cannot call the agent path directly.
    expect(agentSwapSbtcForStx(owner, owner, ONE_SBTC / 10n).result).toBeErr(Cl.uint(ERR_AGENT_NOT_AGENT));
  });

  it("enforces the per-trade ceiling", () => {
    expect(agentSwapSbtcForStx(agent, owner, MAX_SBTC_PER_TRADE + 1n).result).toBeErr(
      Cl.uint(ERR_AGENT_EXCEEDS_PER_TRADE),
    );
  });

  it("enforces the cumulative budget across trades", () => {
    // Budget = 1 sBTC, per-trade cap = 0.5 sBTC. Two 0.5 trades exhaust it; a third must fail.
    expect(agentSwapSbtcForStx(agent, owner, MAX_SBTC_PER_TRADE).result).toBeOk(expect.anything());
    expect(agentSwapSbtcForStx(agent, owner, MAX_SBTC_PER_TRADE).result).toBeOk(expect.anything());
    expect(agentSwapSbtcForStx(agent, owner, 1n).result).toBeErr(Cl.uint(ERR_AGENT_EXCEEDS_BUDGET));
  });

  it("rejects trading more than the owner's escrow holds", () => {
    // Drain most of the escrow, then ask for a trade within the caps but over the balance.
    withdrawSbtc(owner, ESCROW_SBTC - 1000n);
    expect(agentSwapSbtcForStx(agent, owner, MAX_SBTC_PER_TRADE).result).toBeErr(
      Cl.uint(ERR_AGENT_INSUFFICIENT_BALANCE),
    );
  });

  it("stops the agent once the mandate is revoked", () => {
    expect(revokeMandate(owner).result).toBeOk(Cl.bool(true));
    expect(agentSwapSbtcForStx(agent, owner, ONE_SBTC / 10n).result).toBeErr(
      Cl.uint(ERR_AGENT_MANDATE_INACTIVE),
    );
  });

  it("stops the agent once the mandate expires", () => {
    simnet.mineEmptyBlocks(Number(DURATION) + 1);
    expect(agentSwapSbtcForStx(agent, owner, ONE_SBTC / 10n).result).toBeErr(
      Cl.uint(ERR_AGENT_MANDATE_EXPIRED),
    );
  });

  it("requires a mandate to exist at all", () => {
    expect(agentSwapSbtcForStx(agent, stranger, ONE_SBTC / 10n).result).toBeErr(Cl.uint(ERR_AGENT_NO_MANDATE));
  });

  it("leaves agent-acquired funds fully withdrawable by the owner", () => {
    agentSwapSbtcForStx(agent, owner, ONE_SBTC / 10n);
    const stxHeld = agentStx(owner);
    const sbtcHeld = agentSbtc(owner);
    expect(withdrawStx(owner, stxHeld).result).toBeOk(Cl.bool(true));
    expect(withdrawSbtc(owner, sbtcHeld).result).toBeOk(Cl.bool(true));
    expect(agentStx(owner)).toBe(0n);
    expect(agentSbtc(owner)).toBe(0n);
  });
});
