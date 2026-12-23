#!/usr/bin/env python3
"""Download two small public BNB parquet samples and report only their schemas."""
import json
import urllib.request
from datetime import datetime, timezone
import pyarrow.parquet as pq

BASE = "https://aws-public-blockchain.s3.us-east-2.amazonaws.com/"
KEYS = {
    "blocks": "v1.1/bnb/blocks/date=2020-08-29/blocks.parquet",
    "transactions": "v1.1/bnb/transactions/date=2020-08-29/transactions.parquet",
}
report = {
    "checked_at": datetime.now(timezone.utc).isoformat(),
    "anonymous_read_only": True,
    "samples": {},
}
for name, key in KEYS.items():
    path = f"/tmp/bnb-{name}.parquet"
    request = urllib.request.Request(BASE + key, headers={"User-Agent": "bnb-flash-manager-diagnostic/1.0"})
    with urllib.request.urlopen(request, timeout=60) as response, open(path, "wb") as out:
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
    parquet = pq.ParquetFile(path)
    report["samples"][name] = {
        "object_key": key,
        "rows": parquet.metadata.num_rows,
        "row_groups": parquet.metadata.num_row_groups,
        "schema": [{"name": field.name, "type": str(field.type)} for field in parquet.schema_arrow],
    }
print(json.dumps(report, indent=2))
with open("aws-bnb-parquet-schema.json", "w", encoding="utf-8") as f:
    json.dump(report, f, indent=2)
