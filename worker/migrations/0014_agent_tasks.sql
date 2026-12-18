-- Pestaña «Agentes» (parte A). NO toca datos existentes: añade el permiso «Tareas» a server_capabilities
-- (apagado), el programa de cada agente (los existentes son de Hermes), la tabla de tareas y reconstruye
-- audit_log para admitir task.create, task.cancel y task.result. La lista nueva es un superconjunto de la
-- anterior y las filas se copian tal cual.

ALTER TABLE server_capabilities ADD COLUMN allow_tasks INTEGER NOT NULL DEFAULT 0 CHECK (allow_tasks IN (0,1));
ALTER TABLE agents ADD COLUMN runtime TEXT NOT NULL DEFAULT 'hermes'
  CHECK (runtime IN ('hermes','opencode','antigravity'));

-- Título e instrucciones van cifrados juntos (spec_*: JSON {title, body}); respuesta y error también
-- (result_*: JSON {result, error}). AES-GCM con AAD ligado a id, building_id y columna.
CREATE TABLE agent_tasks (
  id               TEXT PRIMARY KEY,
  building_id      TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  profile          TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('sending','queued','running','attention','done',
                                                   'cancelling','cancelled','failed')),
  kanban_id        TEXT,
  spec_ciphertext  TEXT NOT NULL,
  spec_iv          TEXT NOT NULL,
  result_ciphertext TEXT,
  result_iv        TEXT,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  finished_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_building ON agent_tasks(building_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_status ON agent_tasks(building_id, status);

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
                                                  'key.create','key.revoke','key.pty.grant','key.pty.revoke','key.reject',
                                                  'permission.update',
                                                  'task.create','task.cancel','task.result')),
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
