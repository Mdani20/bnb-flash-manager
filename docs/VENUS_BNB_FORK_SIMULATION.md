# Pinned BNB fork simulation — CAKE/USDC candidate

This test executes the draft `VenusCoreFlashExecutor` against real Venus Core,
Liquidator, vToken, BEP-20 and PancakeSwap V2 bytecode/state on a disposable
local BNB Chain fork at block `139735702`.

## Candidate pinned into the test

- Borrower: `0x42e3da8e7c1dbff7f9fe544fff5c4531ecd6f8a4`
- Debt/flash market: vCAKE `0x1610bc33319e9398de5f57b33a5b184c806ad217`
- Debt token: CAKE `0x7083609fce4d1d8dc0c979aab8c869ea2c873402`
- Collateral market: vUSDC `0xeca88125a5adbe82614ffc12d0db554e2e2867c8`
- Collateral token: USDC `0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d`
- Requested close-factor repay: `0.129600161063371323` CAKE
- Same-block off-chain quote: gross before gas `0.005643664903449888` CAKE;
  minimum output after 1% haircut `0.004291226643781675` CAKE
- Swap route: USDC -> WBNB -> CAKE

The test independently recalculates the borrower's actual collateral-backed
repayment using Venus' borrower-aware seize calculator and applies 5% headroom.
It does not trust the off-chain seize estimate as execution authority.

## Fork-only authorization override

Venus requires the address calling `executeFlashLoan` to be authorized in
`authorizedFlashLoan`. The test writes the mapping entry at the documented
Comptroller storage slot 56 using Foundry's local-fork `vm.store`. This override
exists only inside the disposable simulation fork. It does not alter BNB mainnet,
does not authorize a deployed contract, and is not evidence of governance approval.

The test does not change the protocol-wide pause bit. It requires the pinned
state to show flash loans are not paused. It checks the actual vCAKE flash-loan
enablement and cash, borrower collateral, liquidation, redemption, PancakeSwap
execution, flash-loan repayment and residual debt.

## Gas accounting and acceptance

The test runs with a transparent `0.1 gwei` gas-price scenario, adds 21,000
intrinsic gas to measured call gas as a conservative upper bound, and obtains
a same-block WBNB -> CAKE quote from PancakeSwap V2. It emits realized CAKE
profit, gas cost, a 20% gas reserve, net profit and break-even gas price.
The test expects this historical candidate to fail the net-profit gate; if it
does not, the assertion fails and the result must be reviewed rather than
treated as live profitability.

The minimum swap output is deliberately set to 1 raw unit only on the disposable
fork to measure actual proceeds. It is not a live slippage setting.

## Run

GitHub Actions uses the repository secret `BSC_ARCHIVE_RPC_URL` and runs:

```sh
forge test --match-path test/VenusCoreFlashExecutorFork.t.sol \
  --fork-url "$BSC_ARCHIVE_RPC_URL" \
  --fork-block-number 139735702 --chain-id 56 \
  --gas-price 100000000 --gas-report -vvvv
```

No key, wallet signature, transaction submission, deployment, production Worker
change, or D1 write is performed.
