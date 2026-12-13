-- 0013: durable EVM payout and sweep intents.
--
-- EVM broadcast is an external side effect and cannot be made atomic with D1.
-- Before `eth_sendRawTransaction`, persist the exact signed bytes and their hash.
-- If the Worker dies or the RPC response times out, the next cron pass rebroadcasts
-- the same bytes (same nonce and txid), never constructs a second payment.
-- `signing` rows have not reached the network; an expired claim can be released.
-- `prepared` rows are immutable intents and must never lose their nonce lock until
-- a receipt resolves them.

CREATE TABLE IF NOT EXISTS pay_evm_payout_intents (
  withdrawal_id TEXT PRIMARY KEY,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  claim_id TEXT NOT NULL,
  chain TEXT NOT NULL CHECK (chain IN ('bsc', 'polygon')),
  chain_id INTEGER NOT NULL CHECK (chain_id > 0),
  owner TEXT NOT NULL,
  contract TEXT NOT NULL,
  recipient TEXT NOT NULL,
  amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
  reserved_gas_wei TEXT NOT NULL DEFAULT '0',
  nonce INTEGER,
  nonce_key TEXT,
  txid TEXT UNIQUE,
  raw_tx TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('signing', 'prepared', 'broadcast', 'confirmed', 'reverted')),
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pay_evm_payout_intents_status
  ON pay_evm_payout_intents (chain, status, updated_at);

CREATE TABLE IF NOT EXISTS pay_evm_sweep_intents (
  sweep_id TEXT PRIMARY KEY,
  chain TEXT NOT NULL CHECK (chain IN ('bsc', 'polygon')),
  address TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  nonce INTEGER,
  nonce_key TEXT,
  txid TEXT UNIQUE,
  raw_tx TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('signing', 'prepared', 'broadcast')),
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (chain, address)
);
CREATE INDEX IF NOT EXISTS idx_pay_evm_sweep_intents_status
  ON pay_evm_sweep_intents (chain, status, updated_at);
