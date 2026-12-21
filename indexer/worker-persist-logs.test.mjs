import test from "node:test";
import assert from "node:assert/strict";
import { persistLogs } from "./worker.js";
import { EVENT_TOPICS } from "./vtoken-events.js";

const market = "0x1111111111111111111111111111111111111111";
const borrower = "0x2222222222222222222222222222222222222222";
const payer = "0x3333333333333333333333333333333333333333";
const sender = "0x4444444444444444444444444444444444444444";
const recipient = "0x5555555555555555555555555555555555555555";
const tx = n => "0x" + String(n).padStart(64, "0");
const word = value => String(value).toLowerCase().replace(/^0x/, "").padStart(64, "0");

function eventLog(name, values, logIndex) {
  return {
    address: market,
    topics: [EVENT_TOPICS[name]],
    data: "0x" + values.map(word).join(""),
    transactionHash: tx(logIndex),
    blockNumber: "0x64",
    logIndex: "0x" + logIndex.toString(16)
  };
}

function transferLog() {
  return {
    address: market,
    topics: [EVENT_TOPICS.Transfer, "0x" + word(sender), "0x" + word(recipient)],
    data: "0x" + word("9"),
    transactionHash: tx(3),
    blockNumber: "0x65",
    logIndex: "0x3"
  };
}

class RecordingD1 {
  batches = [];
  seenEvents = new Set();

  prepare(sql) {
    return {
      sql,
      values: [],
      bind(...values) {
        this.values = values;
        return this;
      }
    };
  }

  async batch(statements) {
    this.batches.push(statements);
    return statements.map(statement => {
      if (statement.sql.startsWith("INSERT OR IGNORE INTO indexed_events")) {
        const key = String(statement.values[0]) + ":" + String(statement.values[1]);
        if (this.seenEvents.has(key)) return { meta: { changes: 0 } };
        this.seenEvents.add(key);
      }
      return { meta: { changes: 1 } };
    });
  }
}

test("persistLogs deduplicates accounts across multiple events in one chunk", async () => {
  const db = new RecordingD1();
  const logs = [
    eventLog("Borrow", [borrower, "1", "2", "3"], 1),
    eventLog("RepayBorrow", [payer, borrower, "1", "2", "3"], 2),
    transferLog()
  ];

  const result = await persistLogs(db, logs, new Map([[market, "vBNB"]]));

  assert.deepEqual(result, {
    eventsSaved: 3,
    accountsTouched: 3,
    uniqueAccounts: 3
  });

  const eventStatements = db.batches.flat().filter(statement =>
    statement.sql.startsWith("INSERT OR IGNORE INTO indexed_events")
  );
  const accountStatements = db.batches.flat().filter(statement =>
    statement.sql.startsWith("INSERT INTO indexed_accounts")
  );

  assert.equal(eventStatements.length, 3);
  assert.equal(accountStatements.length, 3);
  assert.equal(new Set(accountStatements.map(statement => statement.values[0])).size, 3);
  assert.ok(accountStatements.every(statement =>
    statement.sql.includes("WHERE first_seen_block>excluded.first_seen_block") &&
    statement.sql.includes("event_count<>(SELECT COUNT(*) FROM indexed_events")
  ));
  assert.equal(accountStatements.find(statement => statement.values[0] === borrower).values[3], borrower);
});

test("persistLogs uses idempotent event inserts and reports only newly inserted events", async () => {
  const db = new RecordingD1();
  const log = eventLog("Borrow", [borrower, "1", "2", "3"], 9);

  const first = await persistLogs(db, [log], new Map([[market, "vBNB"]]));
  const replay = await persistLogs(db, [log], new Map([[market, "vBNB"]]));

  assert.equal(first.eventsSaved, 1);
  assert.equal(replay.eventsSaved, 0);
  const eventStatement = db.batches.flat().find(statement =>
    statement.sql.startsWith("INSERT OR IGNORE INTO indexed_events")
  );
  assert.ok(eventStatement);
});
