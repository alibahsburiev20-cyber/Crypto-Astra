-- 0014: scope blockchain events and deposit identities by chain, and retain the
-- actual token/network for history. The append-only pay_ledger is not rebuilt,
-- updated, or rehashed: existing balances and hashes remain byte-for-byte intact.

-- Events previously used (txid, event_index) globally. That is not a safe key
-- across EVM chains: the same signed transaction/log index can exist on two
-- networks. Existing EVM rows are identified by their issued address first,
-- then by known historical token contracts; otherwise a 0x address defaults to
-- the only EVM rail that existed before Polygon was introduced (BSC).
DROP TABLE IF EXISTS pay_chain_events_0014;
CREATE TABLE pay_chain_events_0014 (
  chain        TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
  txid         TEXT NOT NULL,
  event_index  INTEGER NOT NULL,
  block_height INTEGER NOT NULL,
  block_time   INTEGER,
  from_addr    TEXT NOT NULL,
  to_addr      TEXT NOT NULL,
  contract     TEXT NOT NULL,
  amount_micro INTEGER NOT NULL CHECK (amount_micro > 0),
  status       TEXT NOT NULL DEFAULT 'success',
  raw          TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (chain, txid, event_index)
);

INSERT INTO pay_chain_events_0014 (
  chain, txid, event_index, block_height, block_time, from_addr, to_addr,
  contract, amount_micro, status, raw, created_at
)
SELECT
  CASE
    WHEN lower(e.contract) IN (
      '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
      '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'
    ) THEN 'polygon'
    WHEN EXISTS (SELECT 1 FROM pay_addresses a
                  WHERE lower(a.address) = lower(e.to_addr) AND a.chain = 'polygon') THEN 'polygon'
    WHEN lower(e.contract) IN (
      '0x55d398326f99059ff775485246999027b3197955',
      '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
    ) THEN 'bsc'
    WHEN EXISTS (SELECT 1 FROM pay_addresses a
                  WHERE lower(a.address) = lower(e.to_addr) AND a.chain = 'bsc') THEN 'bsc'
    WHEN lower(e.to_addr) LIKE '0x%' THEN 'bsc'
    ELSE 'tron'
  END,
  e.txid, e.event_index, e.block_height, e.block_time, e.from_addr, e.to_addr,
  e.contract, e.amount_micro, e.status, e.raw, e.created_at
FROM pay_chain_events e;

DROP TABLE pay_chain_events;
ALTER TABLE pay_chain_events_0014 RENAME TO pay_chain_events;
CREATE INDEX IF NOT EXISTS idx_pay_chain_events_block ON pay_chain_events (block_height);
CREATE INDEX IF NOT EXISTS idx_pay_chain_events_to ON pay_chain_events (to_addr, block_height);
CREATE INDEX IF NOT EXISTS idx_pay_chain_events_chain_block ON pay_chain_events (chain, block_height);
CREATE INDEX IF NOT EXISTS idx_pay_chain_events_chain_to ON pay_chain_events (chain, to_addr, block_height);

-- Keep the historical deposit row IDs and values. Only add the chain dimension
-- to its unique event key; new IDs for future EVM events are chain-prefixed.
DROP TABLE IF EXISTS pay_deposits_0014;
CREATE TABLE pay_deposits_0014 (
  id            TEXT PRIMARY KEY,
  chain         TEXT NOT NULL DEFAULT 'tron' CHECK (chain IN ('tron', 'bsc', 'polygon')),
  txid          TEXT NOT NULL,
  event_index   INTEGER NOT NULL,
  user_id       TEXT NOT NULL,
  address       TEXT NOT NULL,
  amount_micro  INTEGER NOT NULL CHECK (amount_micro > 0),
  confirmations INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'detected'
    CHECK (status IN ('detected', 'confirmed', 'credited', 'manual', 'ignored')),
  credited_at   INTEGER,
  created_at    INTEGER NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  UNIQUE (chain, txid, event_index)
);

INSERT INTO pay_deposits_0014 (
  id, chain, txid, event_index, user_id, address, amount_micro, confirmations,
  status, credited_at, created_at, note
)
SELECT
  d.id,
  COALESCE(
    (SELECT e.chain FROM pay_chain_events e
      WHERE e.txid = d.txid AND e.event_index = d.event_index
        AND lower(e.to_addr) = lower(d.address)
      LIMIT 1),
    (SELECT a.chain FROM pay_addresses a
      WHERE lower(a.address) = lower(d.address)
      LIMIT 1),
    CASE WHEN lower(d.address) LIKE '0x%' THEN 'bsc' ELSE 'tron' END
  ),
  d.txid, d.event_index, d.user_id, d.address, d.amount_micro, d.confirmations,
  d.status, d.credited_at, d.created_at, d.note
FROM pay_deposits d;

DROP TABLE pay_deposits;
ALTER TABLE pay_deposits_0014 RENAME TO pay_deposits;
CREATE INDEX IF NOT EXISTS idx_pay_deposits_user ON pay_deposits (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pay_deposits_status ON pay_deposits (status, created_at);
CREATE INDEX IF NOT EXISTS idx_pay_deposits_chain_event ON pay_deposits (chain, txid, event_index);

-- Backfill the old, actually-used token as USDT. Its chain/asset is not guessed
-- to be USDC merely because the new deposit rail uses USDC. Where the old raw
-- event identifies a known testnet/mainnet contract, retain that environment;
-- unknown historical EVM deployments stay blank for a safe UI fallback.
CREATE TABLE IF NOT EXISTS pay_deposit_metadata (
  txid        TEXT NOT NULL,
  event_index INTEGER NOT NULL,
  chain       TEXT NOT NULL CHECK (chain IN ('tron', 'bsc', 'polygon')),
  asset       TEXT NOT NULL CHECK (asset IN ('USDT', 'USDC')),
  network     TEXT NOT NULL DEFAULT '' CHECK (network IN ('', 'nile', 'mainnet')),
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (chain, txid, event_index)
);

INSERT INTO pay_deposit_metadata (txid, event_index, chain, asset, network, created_at)
SELECT d.txid, d.event_index, d.chain, 'USDT',
       CASE
         WHEN lower(COALESCE(e.contract, '')) = lower('TXLAQ63Xg1NAzckPwKHvzw7CSEmLMEqcdj') THEN 'nile'
         WHEN lower(COALESCE(e.contract, '')) IN (
           lower('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'),
           '0x55d398326f99059ff775485246999027b3197955',
           '0xc2132d05d31c914a87c6611c10748aeb04b58e8f'
         ) THEN 'mainnet'
         ELSE ''
       END,
       d.created_at
  FROM pay_deposits d
  LEFT JOIN pay_chain_events e
    ON e.chain = d.chain AND e.txid = d.txid AND e.event_index = d.event_index
ON CONFLICT (chain, txid, event_index) DO NOTHING;

CREATE TABLE IF NOT EXISTS pay_tron_address_scans (
  address         TEXT PRIMARY KEY,
  last_scanned_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS pay_deposit_metadata_no_update BEFORE UPDATE ON pay_deposit_metadata
  BEGIN SELECT RAISE(ABORT, 'pay deposit metadata is immutable'); END;
CREATE TRIGGER IF NOT EXISTS pay_deposit_metadata_no_delete BEFORE DELETE ON pay_deposit_metadata
  BEGIN SELECT RAISE(ABORT, 'pay deposit metadata is immutable'); END;
