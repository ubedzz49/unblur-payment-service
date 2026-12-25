-- The admin revenue analysis reads payments by time range (newest first), across all users.
CREATE INDEX IF NOT EXISTS idx_payments_created ON payments (created_at DESC);
