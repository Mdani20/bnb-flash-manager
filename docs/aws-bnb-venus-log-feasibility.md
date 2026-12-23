# AWS BNB dataset: Venus event-log feasibility

## Decision

The inspected public AWS BNB dataset is **not sufficient by itself** to rebuild Venus event history.

## Evidence from the public bucket

The anonymous S3 inventory under `v1.1/bnb/` returned exactly two top-level table prefixes:

- `blocks/`
- `transactions/`

No `logs/`, `receipts/`, or trace table was listed.

The downloaded Parquet samples were read successfully:

- Blocks sample (2020-08-29): 24,606 rows. It includes `logs_bloom` and `receipts_root`, but neither contains the individual event log payloads.
- Transactions sample (2020-08-29): 109 rows. It includes transaction hash, block number, transaction index, from/to, value, gas, gas price, and input. It does not include receipt status, gas used per transaction, or emitted logs.

## What can and cannot be reconstructed

- We can identify transactions sent to known Venus contracts and decode their calldata where the ABI is known.
- We cannot reconstruct emitted Venus events (e.g. Mint, Redeem, Borrow, RepayBorrow, LiquidateBorrow, Transfer) from transaction calldata alone. These events are receipt log records.
- A block's `logs_bloom` is only a probabilistic membership filter; it cannot recover log address, topics, data, or log index.
- `receipts_root` commits to receipt data but is not itself the receipt data. Recovering receipts from the root requires the underlying receipt trie nodes or a source that returns receipts.

## Recommended route

1. Keep AWS Parquet as a free source for block/transaction metadata and for finding likely Venus contract interactions.
2. Do not feed AWS transactions into the existing event indexer as if they were logs.
3. For event backfill, use an endpoint/data source that provides `eth_getLogs` or `eth_getTransactionReceipt`, and verify it against a known Venus event before considering any integration.
4. Keep current cursor unchanged until real logs are retrieved and validated. No production/Preview D1 writes or Worker deployment are authorized by this diagnostic.

This conclusion is limited to the inspected public bucket layout and the actual Parquet schemas tested on 2026-12-23; it does not claim that no other independent public source exists.
