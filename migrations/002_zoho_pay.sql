-- PaySap PostgreSQL Migration (002): Zoho Payments configuration and session cache

ALTER TABLE sellers
  ADD COLUMN IF NOT EXISTS zoho_pay JSONB;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS zoho_session_id TEXT,
  ADD COLUMN IF NOT EXISTS zoho_session_amount_paise BIGINT,
  ADD COLUMN IF NOT EXISTS zoho_session_expires_at BIGINT;
