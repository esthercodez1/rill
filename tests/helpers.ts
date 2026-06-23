import { Cl } from "@stacks/transactions";

// `simnet` is a global injected by vitest-environment-clarinet.
declare const simnet: any;

// Canonical sBTC contracts. Simnet uses the mainnet address; Clarinet remaps on
// deploy. The sBTC suite (token + deposit + registry) is pulled in as a project
// requirement, so we can mint real sBTC the same way the protocol does.
export const SBTC = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token";
export const SBTC_DEPOSIT = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-deposit";
// Default simnet signer = the address that deployed the sBTC contracts.
export const SBTC_DEPLOYER = "SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4";

export const POOL = "rill-pool";
export const AGENT = "rill-agent";

// Pool error codes (see contracts/rill-pool.clar).
export const ERR_ZERO_AMOUNT = 101n;
export const ERR_INSUFFICIENT_LIQUIDITY_MINTED = 105n;
export const ERR_INSUFFICIENT_LIQUIDITY_BURNED = 106n;
export const ERR_INSUFFICIENT_OUTPUT = 108n;
export const ERR_SLIPPAGE = 109n;
export const ERR_INSUFFICIENT_LP_BALANCE = 110n;

// Agent error codes (see contracts/rill-agent.clar).
export const ERR_AGENT_ZERO_AMOUNT = 200n;
export const ERR_AGENT_INSUFFICIENT_BALANCE = 201n;
export const ERR_AGENT_BAD_PARAM = 202n;
export const ERR_AGENT_NO_MANDATE = 203n;
export const ERR_AGENT_MANDATE_INACTIVE = 204n;
export const ERR_AGENT_MANDATE_EXPIRED = 205n;
export const ERR_AGENT_NOT_AGENT = 206n;
export const ERR_AGENT_EXCEEDS_PER_TRADE = 207n;
export const ERR_AGENT_EXCEEDS_BUDGET = 208n;
export const ERR_AGENT_PRICE_TOO_LOW = 209n;

// Agent escrow read helpers.
export const agentSbtc = (who: string): bigint =>
  simnet.callReadOnlyFn(AGENT, "get-sbtc-balance", [Cl.principal(who)], SBTC_DEPLOYER).result
    .value as bigint;
export const agentStx = (who: string): bigint =>
  simnet.callReadOnlyFn(AGENT, "get-stx-balance", [Cl.principal(who)], SBTC_DEPLOYER).result
    .value as bigint;
export const mandateLive = (owner: string): boolean =>
  simnet.callReadOnlyFn(AGENT, "mandate-live", [Cl.principal(owner)], SBTC_DEPLOYER).result
    .type === "true";

// Common amounts.
export const ONE_SBTC = 100_000_000n; // 1 sBTC (8 decimals)
export const ONE_STX = 1_000_000n; // 1 STX (6 decimals, microSTX)

// --- Unwrap helpers ---------------------------------------------------------
export const okUint = (cv: any): bigint => cv.value.value as bigint; // (ok uint)
export const okTuple = (cv: any): Record<string, bigint> => {
  const out: Record<string, bigint> = {};
  for (const [k, v] of Object.entries<any>(cv.value.value)) out[k] = v.value as bigint;
  return out; // (ok { ... })
};

// --- Read-only views --------------------------------------------------------
export const sbtcBalance = (who: string): bigint =>
  simnet.callReadOnlyFn(SBTC, "get-balance", [Cl.principal(who)], who).result.value
    .value as bigint;

export const stxBalance = (who: string): bigint => simnet.getAssetsMap().get("STX")!.get(who) ?? 0n;

export const lpBalance = (who: string): bigint =>
  // `who` may be a contract principal (the pool itself), which is not a valid
  // tx-sender, so read with a fixed standard-principal sender.
  simnet.callReadOnlyFn(POOL, "get-lp-balance", [Cl.principal(who)], SBTC_DEPLOYER).result
    .value as bigint;

export const lpSupply = (): bigint =>
  simnet.callReadOnlyFn(POOL, "get-lp-supply", [], SBTC_DEPLOYER).result.value as bigint;

export const reserves = (): { sbtc: bigint; stx: bigint } => {
  const t = simnet.callReadOnlyFn(POOL, "get-reserves", [], SBTC_DEPLOYER).result.value;
  return { sbtc: t.sbtc.value as bigint, stx: t.stx.value as bigint };
};

export const quoteStxForSbtc = (amountIn: bigint): bigint =>
  simnet.callReadOnlyFn(POOL, "quote-stx-for-sbtc", [Cl.uint(amountIn)], SBTC_DEPLOYER).result
    .value as bigint;

export const quoteSbtcForStx = (amountIn: bigint): bigint =>
  simnet.callReadOnlyFn(POOL, "quote-sbtc-for-stx", [Cl.uint(amountIn)], SBTC_DEPLOYER).result
    .value as bigint;

// --- sBTC minting -----------------------------------------------------------
// sBTC can only be minted by the protocol via a signer-authorized deposit. We
// replicate the real path: read a past burn-block header, then have the default
// signer complete a (synthetic) deposit. Each call uses a unique txid so the
// registry's replay protection is satisfied.
let depositNonce = 0;
const uniqueBuff32 = (): Uint8Array => {
  depositNonce++;
  const b = new Uint8Array(32);
  b[28] = (depositNonce >>> 24) & 0xff;
  b[29] = (depositNonce >>> 16) & 0xff;
  b[30] = (depositNonce >>> 8) & 0xff;
  b[31] = depositNonce & 0xff;
  return b;
};

const burnHeaderCV = (height: number): any | null => {
  const res = simnet.callReadOnlyFn(
    SBTC_DEPOSIT,
    "get-burn-header",
    [Cl.uint(height)],
    SBTC_DEPLOYER,
  ).result as any;
  return res.value ?? null; // OptionalSome -> BufferCV, OptionalNone -> undefined
};

export const mintSbtc = (amount: bigint, recipient: string) => {
  let height = simnet.burnBlockHeight - 1;
  let header: any = null;
  while (height > 0 && header === null) {
    header = burnHeaderCV(height);
    if (header === null) height--;
  }
  if (header === null) throw new Error("no usable burn-block header for sBTC mint");
  return simnet.callPublicFn(
    SBTC_DEPOSIT,
    "complete-deposit-wrapper",
    [
      Cl.buffer(uniqueBuff32()), // txid (unique -> no replay)
      Cl.uint(0), // vout-index
      Cl.uint(amount),
      Cl.principal(recipient),
      header, // burn-hash (pass the chain value straight through)
      Cl.uint(height),
      Cl.buffer(uniqueBuff32()), // sweep-txid
    ],
    SBTC_DEPLOYER,
  );
};

// Convenience: seed a wallet with sBTC and return its starting balances.
export const fundSbtc = (who: string, amount: bigint) => {
  const res = mintSbtc(amount, who);
  return res;
};
