;; rill-agent
;; -----------------------------------------------------------------------------
;; Rill Agent - on-chain trading mandates for autonomous agents on Stacks.
;;
;; This is the agentic layer over the Rill sBTC/STX pool. A user deposits sBTC
;; and/or STX into self-custodied escrow, then authorises an *agent* principal
;; (an AI trading bot, a keeper, a strategy contract) to swap those funds through
;; rill-pool on their behalf - but only inside hard, on-chain guardrails:
;;
;;   - max-*-per-trade : a ceiling on any single trade
;;   - *-cap           : a cumulative budget the agent may never exceed
;;   - max-slippage-bps: the WORST price the owner will tolerate; this contract
;;                       derives the pool min-out itself from a live quote, so a
;;                       careless or malicious agent cannot pass min-out = 0 and
;;                       get sandwiched
;;   - expiry          : the mandate auto-expires at a block height
;;   - revoke-mandate  : the owner can disable the agent at any time
;;
;; What the agent CAN do: decide when and how much to trade. What it CANNOT do:
;; move funds to itself, exceed the budget, trade past expiry, or accept a price
;; worse than the owner's slippage bound. Every swap is settled atomically on
;; rill-pool, and the output is credited straight back to the owner's escrow.
;; Owners can withdraw their balance at any time, mandate or not.
;;
;; This makes "an agent trades for me" a verifiable, bounded, revocable on-chain
;; relationship instead of a custody hand-off.
;; -----------------------------------------------------------------------------

;; --- Errors ------------------------------------------------------------------
(define-constant ERR-ZERO-AMOUNT (err u200))
(define-constant ERR-INSUFFICIENT-BALANCE (err u201))
(define-constant ERR-BAD-PARAM (err u202))
(define-constant ERR-NO-MANDATE (err u203))
(define-constant ERR-MANDATE-INACTIVE (err u204))
(define-constant ERR-MANDATE-EXPIRED (err u205))
(define-constant ERR-NOT-AGENT (err u206))
(define-constant ERR-EXCEEDS-PER-TRADE (err u207))
(define-constant ERR-EXCEEDS-BUDGET (err u208))
(define-constant ERR-PRICE-TOO-LOW (err u209))

;; --- Config ------------------------------------------------------------------
;; Canonical sBTC token; Clarinet auto-remaps this address per network on deploy.
(define-constant SBTC 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token)
(define-constant BPS-DENOM u10000) ;; basis-point denominator (100% = 10000 bps)

;; --- State -------------------------------------------------------------------
;; Self-custodied escrow balances. Funds here always belong to the owner.
(define-map sbtc-balances principal uint)
(define-map stx-balances principal uint)

;; One active mandate per owner. `*-spent` tracks lifetime usage against the cap.
(define-map mandates
  principal
  {
    agent: principal,
    max-sbtc-per-trade: uint,
    max-stx-per-trade: uint,
    sbtc-cap: uint,
    stx-cap: uint,
    sbtc-spent: uint,
    stx-spent: uint,
    max-slippage-bps: uint,
    expiry: uint,
    active: bool,
  }
)

;; --- Read-only views ---------------------------------------------------------
(define-read-only (get-sbtc-balance (who principal))
  (default-to u0 (map-get? sbtc-balances who)))
(define-read-only (get-stx-balance (who principal))
  (default-to u0 (map-get? stx-balances who)))
(define-read-only (get-mandate (owner principal))
  (map-get? mandates owner))

;; Is `owner`'s mandate currently usable by its agent?
(define-read-only (mandate-live (owner principal))
  (match (map-get? mandates owner)
    m (and (get active m) (< stacks-block-height (get expiry m)))
    false))

;; The pool min-out this contract will enforce for a trade, given the owner's
;; slippage bound and a live pool quote. Exposed so agents can simulate first.
(define-read-only (min-out-sbtc-for-stx (owner principal) (amount-in uint))
  (match (map-get? mandates owner)
    m (/ (* (contract-call? .rill-pool quote-sbtc-for-stx amount-in)
            (- BPS-DENOM (get max-slippage-bps m)))
         BPS-DENOM)
    u0))
(define-read-only (min-out-stx-for-sbtc (owner principal) (amount-in uint))
  (match (map-get? mandates owner)
    m (/ (* (contract-call? .rill-pool quote-stx-for-sbtc amount-in)
            (- BPS-DENOM (get max-slippage-bps m)))
         BPS-DENOM)
    u0))

;; --- Escrow: deposits --------------------------------------------------------
(define-public (deposit-sbtc (amount uint))
  (begin
    (asserts! (> amount u0) ERR-ZERO-AMOUNT)
    ;; #[filter(amount)]
    (try! (contract-call? SBTC transfer amount tx-sender current-contract none))
    (map-set sbtc-balances tx-sender (+ (get-sbtc-balance tx-sender) amount))
    (print { event: "deposit", asset: "sbtc", owner: tx-sender, amount: amount })
    (ok true)))

(define-public (deposit-stx (amount uint))
  (begin
    (asserts! (> amount u0) ERR-ZERO-AMOUNT)
    ;; #[filter(amount)]
    (try! (stx-transfer? amount tx-sender current-contract))
    (map-set stx-balances tx-sender (+ (get-stx-balance tx-sender) amount))
    (print { event: "deposit", asset: "stx", owner: tx-sender, amount: amount })
    (ok true)))

;; --- Escrow: withdrawals (owner only, any time) ------------------------------
(define-public (withdraw-sbtc (amount uint))
  (let ((owner tx-sender) (bal (get-sbtc-balance tx-sender)))
    (asserts! (> amount u0) ERR-ZERO-AMOUNT)
    (asserts! (>= bal amount) ERR-INSUFFICIENT-BALANCE)
    (map-set sbtc-balances owner (- bal amount))
    ;; #[filter(amount)]
    (try! (as-contract? ((with-ft SBTC "sbtc-token" amount))
      (try! (contract-call? SBTC transfer amount current-contract owner none))))
    (print { event: "withdraw", asset: "sbtc", owner: owner, amount: amount })
    (ok true)))

(define-public (withdraw-stx (amount uint))
  (let ((owner tx-sender) (bal (get-stx-balance tx-sender)))
    (asserts! (> amount u0) ERR-ZERO-AMOUNT)
    (asserts! (>= bal amount) ERR-INSUFFICIENT-BALANCE)
    (map-set stx-balances owner (- bal amount))
    ;; #[filter(amount)]
    (try! (as-contract? ((with-stx amount))
      (try! (stx-transfer? amount current-contract owner))))
    (print { event: "withdraw", asset: "stx", owner: owner, amount: amount })
    (ok true)))

;; --- Mandates ----------------------------------------------------------------
;; Authorise `agent` to trade the caller's escrow within the given guardrails.
;; Overwrites any existing mandate (and resets the spent counters).
(define-public (set-mandate
    (agent principal)
    (max-sbtc-per-trade uint)
    (max-stx-per-trade uint)
    (sbtc-cap uint)
    (stx-cap uint)
    (max-slippage-bps uint)
    (duration uint))
  (begin
    (asserts! (<= max-slippage-bps BPS-DENOM) ERR-BAD-PARAM)
    (asserts! (> duration u0) ERR-BAD-PARAM)
    ;; #[allow(unchecked_data)]
    (map-set mandates tx-sender {
      agent: agent,
      max-sbtc-per-trade: max-sbtc-per-trade,
      max-stx-per-trade: max-stx-per-trade,
      sbtc-cap: sbtc-cap,
      stx-cap: stx-cap,
      sbtc-spent: u0,
      stx-spent: u0,
      max-slippage-bps: max-slippage-bps,
      expiry: (+ stacks-block-height duration),
      active: true,
    })
    (print { event: "set-mandate", owner: tx-sender, agent: agent,
             expiry: (+ stacks-block-height duration) })
    (ok true)))

;; Disable the mandate. Escrow is untouched and remains withdrawable.
(define-public (revoke-mandate)
  (let ((m (unwrap! (map-get? mandates tx-sender) ERR-NO-MANDATE)))
    (map-set mandates tx-sender (merge m { active: false }))
    (print { event: "revoke-mandate", owner: tx-sender })
    (ok true)))

;; --- Agent-executed swaps ----------------------------------------------------
;; Called by the authorised agent. Swaps `amount-in` of the owner's escrowed sBTC
;; into STX through rill-pool, enforcing every guardrail, and credits the STX
;; back to the owner. The min-out is derived here from the owner's slippage bound
;; - the agent never gets to weaken it.
(define-public (agent-swap-sbtc-for-stx (owner principal) (amount-in uint))
  (let (
      (m (unwrap! (map-get? mandates owner) ERR-NO-MANDATE))
      (bal (get-sbtc-balance owner))
    )
    (asserts! (get active m) ERR-MANDATE-INACTIVE)
    (asserts! (is-eq tx-sender (get agent m)) ERR-NOT-AGENT)
    (asserts! (< stacks-block-height (get expiry m)) ERR-MANDATE-EXPIRED)
    (asserts! (> amount-in u0) ERR-ZERO-AMOUNT)
    (asserts! (<= amount-in (get max-sbtc-per-trade m)) ERR-EXCEEDS-PER-TRADE)
    (asserts! (<= (+ (get sbtc-spent m) amount-in) (get sbtc-cap m)) ERR-EXCEEDS-BUDGET)
    (asserts! (>= bal amount-in) ERR-INSUFFICIENT-BALANCE)
    (let ((min-out (/ (* (contract-call? .rill-pool quote-sbtc-for-stx amount-in)
                         (- BPS-DENOM (get max-slippage-bps m)))
                      BPS-DENOM)))
      (asserts! (> min-out u0) ERR-PRICE-TOO-LOW)
      ;; debit escrow before the external swap
      (map-set sbtc-balances owner (- bal amount-in))
      ;; settle on the pool as this contract, so funds move from/to escrow. The
      ;; sBTC the contract sends into the pool is bounded on-chain by `with-ft`.
      ;; #[filter(amount-in, min-out)]
      (let ((stx-out (try! (as-contract? ((with-ft SBTC "sbtc-token" amount-in))
              (try! (contract-call? .rill-pool swap-sbtc-for-stx amount-in min-out))))))
        (map-set stx-balances owner (+ (get-stx-balance owner) stx-out))
        (map-set mandates owner (merge m { sbtc-spent: (+ (get sbtc-spent m) amount-in) }))
        (print { event: "agent-swap", direction: "sbtc-for-stx", owner: owner,
                 agent: tx-sender, in: amount-in, out: stx-out, min-out: min-out })
        (ok stx-out)))))

;; Mirror direction: swap the owner's escrowed STX into sBTC.
(define-public (agent-swap-stx-for-sbtc (owner principal) (amount-in uint))
  (let (
      (m (unwrap! (map-get? mandates owner) ERR-NO-MANDATE))
      (bal (get-stx-balance owner))
    )
    (asserts! (get active m) ERR-MANDATE-INACTIVE)
    (asserts! (is-eq tx-sender (get agent m)) ERR-NOT-AGENT)
    (asserts! (< stacks-block-height (get expiry m)) ERR-MANDATE-EXPIRED)
    (asserts! (> amount-in u0) ERR-ZERO-AMOUNT)
    (asserts! (<= amount-in (get max-stx-per-trade m)) ERR-EXCEEDS-PER-TRADE)
    (asserts! (<= (+ (get stx-spent m) amount-in) (get stx-cap m)) ERR-EXCEEDS-BUDGET)
    (asserts! (>= bal amount-in) ERR-INSUFFICIENT-BALANCE)
    (let ((min-out (/ (* (contract-call? .rill-pool quote-stx-for-sbtc amount-in)
                         (- BPS-DENOM (get max-slippage-bps m)))
                      BPS-DENOM)))
      (asserts! (> min-out u0) ERR-PRICE-TOO-LOW)
      (map-set stx-balances owner (- bal amount-in))
      ;; STX the contract sends into the pool is bounded on-chain by `with-stx`.
      ;; #[filter(amount-in, min-out)]
      (let ((sbtc-out (try! (as-contract? ((with-stx amount-in))
              (try! (contract-call? .rill-pool swap-stx-for-sbtc amount-in min-out))))))
        (map-set sbtc-balances owner (+ (get-sbtc-balance owner) sbtc-out))
        (map-set mandates owner (merge m { stx-spent: (+ (get stx-spent m) amount-in) }))
        (print { event: "agent-swap", direction: "stx-for-sbtc", owner: owner,
                 agent: tx-sender, in: amount-in, out: sbtc-out, min-out: min-out })
        (ok sbtc-out)))))
