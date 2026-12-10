-- Fase 10: claves de agente (API y MCP). NO toca datos existentes salvo reconstruir audit_log para
-- admitir los tipos de evento nuevos (las filas se copian tal cual).

-- Claves con las que un agente opera los servidores sin sesión de navegador. El secreto NUNCA se
-- guarda: solo su SHA-256 (único). `prefix` son los primeros caracteres visibles para reconocerla.
-- `scopes` es un array JSON de la lista cerrada (la valida el Worker). `building_ids` es NULL (todos
-- los servidores) o un array JSON de ids. Caducidad obligatoria; `revoked_at` la apaga al instante.
CREATE TABLE agent_keys (
  id           TEXT PRIMARY KEY,
  world_id     TEXT NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('api','mcp')),
  secret_hash  TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  scopes       TEXT NOT NULL,
  building_ids TEXT,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  last_used_at TEXT
);
CREATE UNIQUE INDEX idx_agent_keys_secret ON agent_keys(secret_hash);
CREATE INDEX idx_agent_keys_world ON agent_keys(world_id, created_at DESC);

-- Terminal completa: una PERSONA la concede por (clave, servidor). Queda quién y cuándo. Borrar la
-- clave o el servidor borra la concesión.
CREATE TABLE agent_key_pty_grants (
  key_id      TEXT NOT NULL REFERENCES agent_keys(id) ON DELETE CASCADE,
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  granted_by  TEXT NOT NULL,
  granted_at  TEXT NOT NULL,
  PRIMARY KEY (key_id, building_id)
);

-- Auditoría: audit_log tiene un CHECK cerrado en `kind`, así que se reconstruye (como en 0005 y 0007)
-- con los tipos nuevos key.create, key.revoke, key.pty.grant, key.pty.revoke y key.reject. La lista es
-- un superconjunto de la anterior: las filas se copian tal cual (mismo orden de rowid) y, sin FK, el
-- registro sigue sobreviviendo al borrado del servidor.
DROP TABLE IF EXISTS audit_log_new;
CREATE TABLE audit_log_new (
  id                TEXT PRIMARY KEY,
  building_id       TEXT NOT NULL,
  session_id        TEXT,
  actor             TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('terminal.open','terminal.close','command',
                                                  'connector.register','connector.revoke','terminal.toggle',
                                                  'auth.login','auth.fail','auth.logout','auth.lockout',
                                                  'building.delete',
                                                  'action.request','action.result','settings.update',
                                                  'key.create','key.revoke','key.pty.grant','key.pty.revoke','key.reject')),
  mode              TEXT CHECK (mode IS NULL OR mode IN ('readonly','pty')),
  detail_ciphertext TEXT,
  detail_iv         TEXT,
  created_at        TEXT NOT NULL,
  aad_version       INTEGER NOT NULL DEFAULT 1
);

INSERT INTO audit_log_new (id, building_id, session_id, actor, kind, mode, detail_ciphertext, detail_iv, created_at, aad_version)
  SELECT id, building_id, session_id, actor, kind, mode, detail_ciphertext, detail_iv, created_at, aad_version
    FROM audit_log ORDER BY rowid;

DROP TABLE audit_log;
ALTER TABLE audit_log_new RENAME TO audit_log;
CREATE INDEX IF NOT EXISTS idx_audit_building ON audit_log(building_id, created_at DESC);
