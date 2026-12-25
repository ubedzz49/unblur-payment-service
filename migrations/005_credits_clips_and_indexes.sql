-- Answer clip purchases are payments too.
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_type_check;
ALTER TABLE payments ADD CONSTRAINT payments_type_check
  CHECK (type IN ('resolution', 'seminar_entry', 'gd_organizer', 'gd_entry', 'answer_clip'));
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_reference_type_check;
ALTER TABLE payments ADD CONSTRAINT payments_reference_type_check
  CHECK (reference_type IN ('booking', 'seminar_registration', 'gd', 'gd_participant', 'clip_purchase'));
-- 'INR' (amounts in paise) or 'CREDITS' (amounts in credits, 1 credit = 1 minute of help)
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_currency_check;
ALTER TABLE payments ADD CONSTRAINT payments_currency_check CHECK (currency IN ('INR', 'CREDITS'));

-- Teach-to-learn credits. The balance is a cached sum of the ledger, changed only together with
-- a ledger row in one transaction; the CHECK makes an overdraft impossible even under races.
CREATE TABLE IF NOT EXISTS credit_accounts (
  user_id UUID PRIMARY KEY,
  balance INTEGER NOT NULL CHECK (balance >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES credit_accounts (user_id),
  delta INTEGER NOT NULL CHECK (delta <> 0),
  reason TEXT NOT NULL CHECK (reason IN ('welcome', 'payment', 'refund', 'payout')),
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- the same movement can never be applied twice, so retried calls are safe
  UNIQUE (user_id, reason, reference_id)
);
CREATE INDEX IF NOT EXISTS credit_ledger_user_created_idx ON credit_ledger (user_id, created_at DESC);

-- Data layer: the UNIQUE (reference_type, reference_id) constraint already has an index, so this
-- copy only cost writes. Spend-this-month reads a payer's completed payments by date. The hold
-- sweep only ever looks at held payouts by release time.
DROP INDEX IF EXISTS idx_payments_reference;
CREATE INDEX IF NOT EXISTS idx_payments_user_status_created ON payments (user_id, status, created_at);
DROP INDEX IF EXISTS idx_payments_user;
CREATE INDEX IF NOT EXISTS idx_payouts_held_until ON payouts (hold_until) WHERE status = 'held';
