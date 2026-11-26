-- Fase 3 (IMPLEMENTATION §3, §7, §8): connectors reales, tokens de un solo uso, auditoría
-- cifrada (AES-GCM) y origen de agentes/pisos. Solo se guardan HASHES (SHA-256) de tokens y
-- secretos; el detalle de la auditoría se guarda cifrado (texto cifrado + IV, en base64).

-- connectors (§4) + estado, huella del servidor, hash del secreto y modo terminal.
-- token_hash (§4) = hash del token de instalación con el que se registró.
ALTER TABLE connectors ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
  CHECK (status IN ('pending','online','offline','revoked'));
ALTER TABLE connectors ADD COLUMN hostname TEXT;
ALTER TABLE connectors ADD COLUMN fingerprint TEXT;          -- JSON {hostname, os, arch, version}
ALTER TABLE connectors ADD COLUMN secret_hash TEXT;
ALTER TABLE connectors ADD COLUMN terminal_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (terminal_enabled IN (0, 1));
ALTER TABLE connectors ADD COLUMN created_at TEXT;

CREATE UNIQUE INDEX idx_connectors_secret ON connectors(secret_hash) WHERE secret_hash IS NOT NULL;
CREATE INDEX idx_connectors_building ON connectors(building_id, created_at DESC);

-- Tokens de instalación: 10 min, un solo uso (used_at), consumo atómico con UPDATE … RETURNING.
CREATE TABLE connector_tokens (
  token_hash  TEXT PRIMARY KEY,
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL
);

-- Auditoría: sin FK a buildings a propósito (el registro sobrevive al borrado del servidor).
CREATE TABLE audit_log (
  id                TEXT PRIMARY KEY,
  building_id       TEXT NOT NULL,
  session_id        TEXT,
  actor             TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('terminal.open','terminal.close','command',
                                                  'connector.register','connector.revoke','terminal.toggle')),
  mode              TEXT CHECK (mode IS NULL OR mode IN ('readonly','pty')),
  detail_ciphertext TEXT,
  detail_iv         TEXT,
  created_at        TEXT NOT NULL
);

CREATE INDEX idx_audit_building ON audit_log(building_id, created_at DESC);

-- Origen de agentes y pisos: demo (seed), manual (REST) o hermes (descubierto por el connector).
ALTER TABLE agents ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'
  CHECK (source IN ('demo','manual','hermes'));
ALTER TABLE floors ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'
  CHECK (source IN ('demo','manual','hermes'));

UPDATE agents SET source = 'demo' WHERE id IN (
  'roxy', 'disk-watch', 'builder', 'n8n-runner', 'seo-scout', 'planner', 'cron-bot',
  'video-maker', 'blog-writer', 'gentle', 'napper', 'edge-guard', 'deploy-dj'
);
UPDATE floors SET source = 'demo' WHERE id IN (
  'dokploy-01-infra', 'dokploy-01-workspace', 'dokploy-01-marketing', 'dokploy-01-management', 'dokploy-01-bar',
  'hermes-local-marketing', 'hermes-local-workspace', 'hermes-local-recreation',
  'workers-edge-infra', 'workers-edge-disco'
);
