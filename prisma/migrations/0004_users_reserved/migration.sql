-- Split the user's credits into two buckets:
--   balance  = available credits (can be spent on new jobs)
--   reserved = credits held by jobs that are not settled yet
-- reserve: balance -> reserved | capture: reserved -> spent | release: reserved -> balance
ALTER TABLE "users" ADD COLUMN "reserved" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD CONSTRAINT "users_reserved_nonnegative" CHECK ("reserved" >= 0);

-- Backfill from the ledger: every reserve not yet captured or released is still held.
UPDATE "users" u SET "reserved" = l.held
FROM (
  SELECT user_id,
         SUM(CASE type WHEN 'reserve' THEN amount WHEN 'capture' THEN -amount WHEN 'release' THEN -amount ELSE 0 END) AS held
  FROM ledger_entries GROUP BY user_id
) l
WHERE l.user_id = u.id AND l.held <> 0;
