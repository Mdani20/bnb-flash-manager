#!/usr/bin/env python3
"""Read-only sample of public AWS BNB Parquet object layout."""
import json
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

BASE = "https://aws-public-blockchain.s3.us-east-2.amazonaws.com/"
NS = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}

def list_objects(prefix, limit=20):
    params = {"list-type": "2", "prefix": prefix, "max-keys": str(limit)}
    url = BASE + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "bnb-flash-manager-readonly-layout/1.0"})
    with urllib.request.urlopen(req, timeout=40) as response:
        root = ET.fromstring(response.read())
    objects = []
    for item in root.findall("s3:Contents", NS):
        objects.append({
            "key": item.findtext("s3:Key", default="", namespaces=NS),
            "size": int(item.findtext("s3:Size", default="0", namespaces=NS)),
            "last_modified": item.findtext("s3:LastModified", default="", namespaces=NS),
        })
    return {
        "prefix": prefix,
        "objects": objects,
        "is_truncated": root.findtext("s3:IsTruncated", default="false", namespaces=NS),
    }

def main():
    report = {
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "read_only": True,
        "no_credentials_used": True,
        "samples": [
            list_objects("v1.1/bnb/blocks/date=2020-08-29/"),
            list_objects("v1.1/bnb/transactions/date=2023-02-24/"),
            list_objects("v1.1/bnb/transactions/date=2023-05-25/"),
        ],
        "notes": [
            "Only public S3 object names and metadata are listed.",
            "No Parquet payloads are downloaded; no D1 writes, cursor changes, deployments, wallets, or transactions."
        ],
    }
    with open("aws-bnb-parquet-layout.json", "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))

if __name__ == "__main__":
    main()
