#!/usr/bin/env python3
"""Read-only inventory of sample public BNB parquet object keys."""
import json
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

BUCKET = "aws-public-blockchain"
REGION = "us-east-2"
BASE = f"https://{BUCKET}.s3.{REGION}.amazonaws.com/"
SAMPLES = [
    "v1.1/bnb/blocks/date=2020-08-29/",
    "v1.1/bnb/transactions/date=2020-08-29/",
]

def list_prefix(prefix):
    params = urllib.parse.urlencode({"list-type": "2", "prefix": prefix, "max-keys": "20"})
    req = urllib.request.Request(BASE + "?" + params, headers={"User-Agent": "bnb-flash-manager-diagnostic/1.0"})
    with urllib.request.urlopen(req, timeout=30) as response:
        root = ET.fromstring(response.read())
    ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
    return {
        "prefix": prefix,
        "is_truncated": root.findtext("s3:IsTruncated", namespaces=ns),
        "objects": [
            {
                "key": item.findtext("s3:Key", namespaces=ns),
                "size_bytes": int(item.findtext("s3:Size", default="0", namespaces=ns)),
                "last_modified": item.findtext("s3:LastModified", namespaces=ns),
                "storage_class": item.findtext("s3:StorageClass", namespaces=ns),
            }
            for item in root.findall("s3:Contents", ns)
        ],
    }

report = {
    "checked_at": datetime.now(timezone.utc).isoformat(),
    "bucket": BUCKET,
    "region": REGION,
    "anonymous_read_only": True,
    "samples": [list_prefix(prefix) for prefix in SAMPLES],
    "limitations": [
        "Lists object metadata only; does not download parquet payloads.",
        "Does not write D1, move an index cursor, deploy a Worker, or submit transactions.",
    ],
}
print(json.dumps(report, indent=2))
with open("aws-bnb-parquet-sample-keys.json", "w", encoding="utf-8") as f:
    json.dump(report, f, indent=2)
