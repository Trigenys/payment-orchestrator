-- Subscription payment links collected through CamPay.
-- Additive: no existing table is altered. One row per (environment, request_id)
-- makes link creation idempotent; the CamPay reference is unique per environment.
-- No full phone number is stored, only a masked hint.
CREATE TABLE IF NOT EXISTS campay_payment_links (
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
  request_id TEXT NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_.:-]{1,100}$'),
  reference TEXT CHECK (reference IS NULL OR reference ~ '^[A-Za-z0-9_.:-]{1,160}$'),
  account_id TEXT NOT NULL CHECK (account_id ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  plan TEXT NOT NULL CHECK (plan ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  months INTEGER NOT NULL CHECK (months BETWEEN 1 AND 120),
  amount_xaf INTEGER NOT NULL CHECK (amount_xaf > 0),
  fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
  phone_hint TEXT,
  link_url TEXT,
  status TEXT NOT NULL CHECK (status IN ('creating', 'pending', 'paid', 'failed', 'creation_failed')),
  provider_status TEXT,
  last_error_code TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  last_checked_at TIMESTAMPTZ,
  extension_applied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (environment, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS campay_payment_links_reference_idx
  ON campay_payment_links (environment, reference) WHERE reference IS NOT NULL;
