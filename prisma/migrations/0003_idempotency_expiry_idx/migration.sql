-- Lets the periodic sweeper find expired idempotency keys without scanning the whole table.
CREATE INDEX "idempotency_keys_expires_idx" ON "idempotency_keys" ("expires_at");
