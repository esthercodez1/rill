;; rill-pool
;; -----------------------------------------------------------------------------
;; Rill - a minimal constant-product (x * y = k) AMM pool for Stacks.
;;
;; A single pool pairs sBTC (reserve X) with native STX (reserve Y). Liquidity
;; providers deposit both assets and receive RILL-LP shares; traders swap one
;; asset for the other against the constant-product curve with a flat 0.30% fee
;; that accrues to LPs. There is no price oracle and no liquidation engine -
;; price is discovered entirely on-curve, which keeps the contract small,
;; self-contained, and fully unit-testable.
;;
;; Why sBTC + STX
;;  - sBTC is the canonical, already-deployed Bitcoin asset on Stacks; STX is the
;;    canonical native asset. No mock tokens are introduced anywhere.
;;  - Both legs are statically known, so every outflow of the pool's own assets
;;    is bounded on-chain by a Clarity-4 `as-contract?` allowance (`with-ft` for
;;    sBTC, `with-stx` for STX). The pool can never move more than the exact
;;    amount each operation accounts for.
;;
;; Design notes
;;  - Reserves are tracked explicitly (reserve-sbtc / reserve-stx) rather than
;;    read from balances, so unsolicited "donations" cannot move the price.
;;  - sBTC is referenced at its canonical mainnet address; Clarinet remaps it to
;;    the testnet sBTC contract when generating deployments.
;;  - First liquidity permanently locks MINIMUM-LIQUIDITY shares to the contract
;;    itself, neutralising the classic first-depositor share-inflation attack.
;; -----------------------------------------------------------------------------

;; RILL-LP - the pool share token. Internal fungible token; balances are claims
;; on a pro-rata slice of both reserves.
(define-fungible-token rill-lp)

;; --- Errors ------------------------------------------------------------------
(define-constant ERR-ZERO-AMOUNT (err u101))
(define-constant ERR-INSUFFICIENT-LIQUIDITY-MINTED (err u105))
(define-constant ERR-INSUFFICIENT-LIQUIDITY-BURNED (err u106))
(define-constant ERR-INSUFFICIENT-OUTPUT (err u108))
(define-constant ERR-SLIPPAGE (err u109))
(define-constant ERR-INSUFFICIENT-LP-BALANCE (err u110))

;; --- Config ------------------------------------------------------------------
;; Canonical sBTC token; Clarinet auto-remaps this address per network on deploy.
(define-constant SBTC 'SM3VDXK3WZZSA84XXFKAFAF15NNZX32CTSG82JFQ4.sbtc-token)
(define-constant FEE-NUM u997)            ;; 0.30% fee -> keep 99.7% of input
(define-constant FEE-DEN u1000)
(define-constant MINIMUM-LIQUIDITY u1000) ;; locked forever on first mint

;; --- State -------------------------------------------------------------------
(define-data-var reserve-sbtc uint u0) ;; sBTC reserve (8 decimals)
(define-data-var reserve-stx uint u0)  ;; STX reserve (microSTX, 6 decimals)

;; --- Read-only views ---------------------------------------------------------
(define-read-only (get-reserves)
  { sbtc: (var-get reserve-sbtc), stx: (var-get reserve-stx) }
)
(define-read-only (get-lp-supply) (ft-get-supply rill-lp))
(define-read-only (get-lp-balance (who principal)) (ft-get-balance rill-lp who))

;; Pure constant-product quote with the 0.30% fee folded in.
;; out = (in * 997 * reserve-out) / (reserve-in * 1000 + in * 997)
(define-read-only (get-amount-out (amount-in uint) (reserve-in uint) (reserve-out uint))
  (if (or (is-eq amount-in u0) (is-eq reserve-in u0) (is-eq reserve-out u0))
    u0
    (let ((amount-in-with-fee (* amount-in FEE-NUM)))
      (/ (* amount-in-with-fee reserve-out)
         (+ (* reserve-in FEE-DEN) amount-in-with-fee)))))

;; Quote helpers against the live reserves.
(define-read-only (quote-stx-for-sbtc (amount-in uint))
  (get-amount-out amount-in (var-get reserve-stx) (var-get reserve-sbtc)))
(define-read-only (quote-sbtc-for-stx (amount-in uint))
  (get-amount-out amount-in (var-get reserve-sbtc) (var-get reserve-stx)))

;; --- Internal helpers --------------------------------------------------------
(define-private (min-uint (a uint) (b uint)) (if (< a b) a b))

;; -----------------------------------------------------------------------------
;; Liquidity
;; -----------------------------------------------------------------------------

;; Deposit sBTC + STX and mint RILL-LP shares.
;;  - First provider seeds the price; shares = STX deposited, less the permanent
;;    MINIMUM-LIQUIDITY lock.
;;  - Later providers must match the current reserve ratio. Shares are minted at
;;    min(sbtc-ratio, stx-ratio) and only the matching amounts are pulled in, so
;;    a lopsided deposit cannot grief the pool (excess stays with the provider).
;; `min-liquidity` is the caller's slippage floor on shares minted.
(define-public (add-liquidity (amount-sbtc uint) (amount-stx uint) (min-liquidity uint))
  (let (
      (supply (ft-get-supply rill-lp))
      (provider tx-sender)
    )
    (asserts! (and (> amount-sbtc u0) (> amount-stx u0)) ERR-ZERO-AMOUNT)
    (if (is-eq supply u0)
      ;; ---- first provider ----
      (let ((liquidity (- amount-stx MINIMUM-LIQUIDITY)))
        (asserts! (> amount-stx MINIMUM-LIQUIDITY) ERR-INSUFFICIENT-LIQUIDITY-MINTED)
        (asserts! (>= liquidity min-liquidity) ERR-SLIPPAGE)
        ;; #[filter(amount-sbtc)]
        (try! (contract-call? SBTC transfer amount-sbtc provider current-contract none))
        ;; #[filter(amount-stx)]
        (try! (stx-transfer? amount-stx provider current-contract))
        (try! (ft-mint? rill-lp MINIMUM-LIQUIDITY current-contract))
        (try! (ft-mint? rill-lp liquidity provider))
        (var-set reserve-sbtc amount-sbtc)
        (var-set reserve-stx amount-stx)
        (print { event: "add-liquidity", provider: provider, sbtc: amount-sbtc, stx: amount-stx, minted: liquidity })
        (ok liquidity))
      ;; ---- subsequent provider ----
      (let (
          (rs (var-get reserve-sbtc))
          (rt (var-get reserve-stx))
          (liquidity (min-uint (/ (* amount-sbtc supply) (var-get reserve-sbtc))
                               (/ (* amount-stx supply) (var-get reserve-stx))))
        )
        (asserts! (> liquidity u0) ERR-INSUFFICIENT-LIQUIDITY-MINTED)
        (asserts! (>= liquidity min-liquidity) ERR-SLIPPAGE)
        (let (
            (actual-sbtc (/ (* liquidity rs) supply))
            (actual-stx (/ (* liquidity rt) supply))
          )
          ;; #[filter(actual-sbtc)]
          (try! (contract-call? SBTC transfer actual-sbtc provider current-contract none))
          ;; #[filter(actual-stx)]
          (try! (stx-transfer? actual-stx provider current-contract))
          (try! (ft-mint? rill-lp liquidity provider))
          (var-set reserve-sbtc (+ rs actual-sbtc))
          (var-set reserve-stx (+ rt actual-stx))
          (print { event: "add-liquidity", provider: provider, sbtc: actual-sbtc, stx: actual-stx, minted: liquidity })
          (ok liquidity))))))

;; Burn RILL-LP shares and withdraw the pro-rata slice of both reserves.
;; `min-sbtc` / `min-stx` are the caller's slippage floors.
(define-public (remove-liquidity (liquidity uint) (min-sbtc uint) (min-stx uint))
  (let (
      (provider tx-sender)
      (supply (ft-get-supply rill-lp))
      (rs (var-get reserve-sbtc))
      (rt (var-get reserve-stx))
    )
    (asserts! (> liquidity u0) ERR-ZERO-AMOUNT)
    (asserts! (>= (ft-get-balance rill-lp provider) liquidity) ERR-INSUFFICIENT-LP-BALANCE)
    (let (
        (amount-sbtc (/ (* liquidity rs) supply))
        (amount-stx (/ (* liquidity rt) supply))
      )
      (asserts! (and (> amount-sbtc u0) (> amount-stx u0)) ERR-INSUFFICIENT-LIQUIDITY-BURNED)
      (asserts! (and (>= amount-sbtc min-sbtc) (>= amount-stx min-stx)) ERR-SLIPPAGE)
      (try! (ft-burn? rill-lp liquidity provider))
      (var-set reserve-sbtc (- rs amount-sbtc))
      (var-set reserve-stx (- rt amount-stx))
      ;; sBTC out - bounded on-chain by an explicit allowance.
      ;; #[filter(amount-sbtc)]
      (try! (as-contract? ((with-ft SBTC "sbtc-token" amount-sbtc))
        (try! (contract-call? SBTC transfer amount-sbtc current-contract provider none))))
      ;; STX out - bounded on-chain by an explicit allowance.
      ;; #[filter(amount-stx)]
      (try! (as-contract? ((with-stx amount-stx))
        (try! (stx-transfer? amount-stx current-contract provider))))
      (print { event: "remove-liquidity", provider: provider, sbtc: amount-sbtc, stx: amount-stx, burned: liquidity })
      (ok { sbtc: amount-sbtc, stx: amount-stx }))))

;; -----------------------------------------------------------------------------
;; Swaps
;; -----------------------------------------------------------------------------

;; Swap STX in for sBTC out. `min-out` is the caller's slippage floor.
(define-public (swap-stx-for-sbtc (amount-in uint) (min-out uint))
  (let (
      (trader tx-sender)
      (rs (var-get reserve-sbtc))
      (rt (var-get reserve-stx))
    )
    (asserts! (> amount-in u0) ERR-ZERO-AMOUNT)
    (let ((amount-out (get-amount-out amount-in rt rs)))
      (asserts! (> amount-out u0) ERR-INSUFFICIENT-OUTPUT)
      (asserts! (>= amount-out min-out) ERR-SLIPPAGE)
      ;; #[filter(amount-in)]
      (try! (stx-transfer? amount-in trader current-contract))
      ;; #[filter(amount-out)]
      (try! (as-contract? ((with-ft SBTC "sbtc-token" amount-out))
        (try! (contract-call? SBTC transfer amount-out current-contract trader none))))
      (var-set reserve-stx (+ rt amount-in))
      (var-set reserve-sbtc (- rs amount-out))
      (print { event: "swap", direction: "stx-for-sbtc", trader: trader, in: amount-in, out: amount-out })
      (ok amount-out))))

;; Swap sBTC in for STX out. `min-out` is the caller's slippage floor.
(define-public (swap-sbtc-for-stx (amount-in uint) (min-out uint))
  (let (
      (trader tx-sender)
      (rs (var-get reserve-sbtc))
      (rt (var-get reserve-stx))
    )
    (asserts! (> amount-in u0) ERR-ZERO-AMOUNT)
    (let ((amount-out (get-amount-out amount-in rs rt)))
      (asserts! (> amount-out u0) ERR-INSUFFICIENT-OUTPUT)
      (asserts! (>= amount-out min-out) ERR-SLIPPAGE)
      ;; #[filter(amount-in)]
      (try! (contract-call? SBTC transfer amount-in trader current-contract none))
      ;; #[filter(amount-out)]
      (try! (as-contract? ((with-stx amount-out))
        (try! (stx-transfer? amount-out current-contract trader))))
      (var-set reserve-sbtc (+ rs amount-in))
      (var-set reserve-stx (- rt amount-out))
      (print { event: "swap", direction: "sbtc-for-stx", trader: trader, in: amount-in, out: amount-out })
      (ok amount-out))))

;; -----------------------------------------------------------------------------
;; RILL-LP transfer - lets LP shares be moved/composed like any token balance.
;; -----------------------------------------------------------------------------
(define-public (transfer-lp (amount uint) (recipient principal))
  (begin
    (asserts! (> amount u0) ERR-ZERO-AMOUNT)
    ;; #[filter(amount, recipient)]
    (try! (ft-transfer? rill-lp amount tx-sender recipient))
    (ok true)))
