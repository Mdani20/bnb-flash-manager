-- Read-only diagnostic for the existing membership/payment schema.
-- Run this in the Cloudflare D1 console and share the result before applying
-- any membership migration. This query does not read member/payment row data
-- and does not modify or delete anything.

SELECT
  type,
  name,
  tbl_name,
  sql
FROM sqlite_master
WHERE type IN ('table', 'index')
  AND (
    lower(name) LIKE '%member%'
    OR lower(name) LIKE '%payment%'
    OR lower(name) LIKE '%subscription%'
    OR lower(name) LIKE '%plan%'
  )
ORDER BY type, name;
