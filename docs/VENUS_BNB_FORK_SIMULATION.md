# Pinned BNB fork simulation

This test executes the draft `VenusCoreFlashExecutor` against real Venus Core,
Liquidator, vToken, BEP-20 and PancakeSwap V2 bytecode/state on a disposable
local fork at block `139717023`.

## Candidate pinned into the test

- Borrower: `0xd15a9a3a1b833552d57b5e11e963bdf1ecabe084`
- Debt/flash market: vUSDT `0xfd5840cd36d94d7229439859c0112a4185bc0255`
- Collateral market: `0x972207a639cc1b374b893cc33fa251b55ceb7c07`
- Original close-factor repay request: `0.205286587948994209` USDT
- Borrower's actual collateral balance: `12,131` raw vToken units
- Venus borrower-aware seize quote for the original request: `839,449` vToken units (exceeds balance)
- Maximum collateral-backed repay: `0.002966868187407594` USDT
- Test repay after 5% collateral headroom: `0.002818524778037214` USDT
- Collateral route: BETH -> WBNB -> USDT

## Measured historical result

At block `139717023`, with a `0.1 gwei` gas-price scenario:

| Metric | Result |
|---|---:|
| Realized profit before gas | `0.000651653233940994` USDT |
| Gas cost estimate | `0.146366862514814504` USDT |
| Gas reserve (20%) | `0.175640235017777405` USDT |
| Net profit after reserve | `0` USDT |
| Break-even gas price | `445,219` wei |

The fork execution and repayment path succeeded, but this candidate is not net-profitable.
The test passes only when the historical candidate is correctly rejected by the net-profit gate.
The minimum output is deliberately set to 1 only on the disposable fork so the test can
measure actual proceeds; this is not a live slippage setting.

## Fork-only authorization override

Venus requires the address calling `executeFlashLoan` to be authorized in
`authorizedFlashLoan`. The test writes the mapping entry at the documented
Comptroller storage slot 56 using Foundry's local-fork `vm.store`. This override
exists only inside the disposable simulation fork. It does not alter BNB mainnet,
does not authorize a deployed contract, and is not evidence of governance approval.

The test does not change the global flash-loan pause bit. It requires the pinned
state to show flash loans are not globally paused. Before requesting a flash loan, the
Executor calls the BNB Core borrower-aware seize calculator and rejects a quote that
exceeds the borrower's actual vToken balance. It also checks the actual market listing,
flash-loan enablement, market cash, borrower restriction, liquidation, collateral
redemption, swap, flash repayment and residual debt.

## Gas accounting

The test runs with a transparent `0.1 gwei` gas-price scenario, adds 21,000
intrinsic gas to its measured call gas as a conservative upper bound, and obtains
a WBNB -> USDT quote from PancakeSwap V2 at the same pinned block. It emits:
realized debt-token profit, gas cost, a 20% gas reserve, net profit and the
break-even gas price. This is a historical block simulation, not a current quote.

## Run

GitHub Actions uses the repository secret `BSC_ARCHIVE_RPC_URL` and runs:

```sh
forge test --match-path test/VenusCoreFlashExecutorFork.t.sol \
  --fork-url "$BSC_ARCHIVE_RPC_URL" \
  --fork-block-number 139717023 --chain-id 56 \
  --gas-price 100000000 --gas-report -vvvv
```

No key, wallet signature, transaction submission, deployment, production Worker
change, or D1 write is performed.
