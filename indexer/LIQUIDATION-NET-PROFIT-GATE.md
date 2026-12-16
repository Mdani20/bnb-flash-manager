# Liquidation net-profit gate

This module is an off-chain, fail-closed accounting gate. It does not build, sign,
or submit transactions and it does not authorize the Executor.

## Required evidence

- A successful simulation of the exact liquidation call on BNB Chain (chain ID 56).
- The simulation block number.
- Gas used and effective gas price from the simulated/actual execution.
- A debt-token-per-BNB quote expressed as raw debt-token units for exactly 1 BNB.
- The price quote must be from the same block as the simulation.
- Gross profit must already include the selected DEX minimum-output/slippage haircut.
- Any additional costs (flash-loan premium not already netted, builder/relay fee, etc.)
  must be supplied in raw debt-token units.

The gas reserve defaults to 20% above measured gas cost. The default minimum
net-profit threshold is one raw debt-token unit; production policy should set a
meaningful minimum in the debt token's decimals.

## Formula

`gasCostRaw = ceil(gasUsed * effectiveGasPriceWei * debtTokenRawPerBnb / 1e18)`

`gasReserveRaw = ceil(gasCostRaw * (10000 + safetyBufferBps) / 10000)`

`netProfitRaw = max(0, grossProfitRaw - gasReserveRaw - extraCostsRaw)`

Only `status: net_profitable` passes. Missing simulation, wrong chain, invalid
quotes, or block mismatch throw and must be treated as a rejected candidate.

## Important

The historical candidate report is not enough to pass this gate: it contains
gross-before-gas profit and no exact executor gas measurement. Do not substitute
a spot BNB price or an unrelated block quote. The current Venus Executor remains
unmerged and undeployed; this module does not change that state.
