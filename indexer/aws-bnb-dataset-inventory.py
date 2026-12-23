#!/usr/bin/env python3
"""Read-only inventory of the public AWS BNB Chain dataset."""
import json
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

BASE = "https://aws-public-blockchain.s3.us-east-2.amazonaws.com/"
PREFIX = "v1.1/bnb/"
NS = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}

def list_prefix(prefix, delimiter="/", max_keys=1000):
    params = {"list-type": "2", "prefix": prefix, "max-keys": str(max_keys)}
    if delimiter:
        params["delimiter"] = delimiter
    url = BASE + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"User-Agent": "bnb-flash-manager-readonly-diagnostic/1.0"})
    with urllib.request.urlopen(req, timeout=40) as response:
        root = ET.fromstring(response.read())
    keys = []
    for item in root.findall("s3:Contents", NS):
        keys.append({
            "key": item.findtext("s3:Key", default="", namespaces=NS),
            "size": int(item.findtext("s3:Size", default="0", namespaces=NS)),
            "last_modified": item.findtext("s3:LastModified", default="", namespaces=NS),
        })
    folders = [x.findtext("s3:Prefix", default="", namespaces=NS)
               for x in root.findall("s3:CommonPrefixes", NS)]
    return {"prefix": prefix, "keys": keys, "folders": folders,
            "is_truncated": root.findtext("s3:IsTruncated", default="false", namespaces=NS)}

def main():
    report = {
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "bucket": "aws-public-blockchain",
        "region": "us-east-2",
        "prefix": PREFIX,
        "read_only": True,
        "no_credentials_used": True,
        "root": list_prefix(PREFIX),
        "children": [],
        "notes": [
            "This diagnostic only lists public S3 object metadata.",
            "It does not download blockchain data, write D1, move an index cursor, deploy a Worker, or submit transactions."
        ]
    }
    for folder in report["root"]["folders"]:
        report["children"].append(list_prefix(folder))
    # Also test the published bucket browser index, without assuming its format.
    try:
        req = urllib.request.Request(BASE + "index.html", headers={"User-Agent": "bnb-flash-manager-readonly-diagnostic/1.0"})
        with urllib.request.urlopen(req, timeout=30) as response:
            body = response.read(250000).decode("utf-8", "replace")
            report["browser_index"] = {
                "http_status": response.status,
                "content_type": response.headers.get("Content-Type"),
                "mentions_bnb_prefix": "v1.1/bnb" in body or "bnb/" in body,
                "sample": body[:1200]
            }
    except Exception as exc:
        report["browser_index"] = {"error": type(exc).__name__ + ": " + str(exc)[:240]}
    with open("aws-bnb-dataset-inventory.json", "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    print(json.dumps(report, indent=2))

if __name__ == "__main__":
    main()
