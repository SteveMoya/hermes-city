-- Fase 5 (administración de servidores, notificaciones). NO toca datos existentes: crea tablas nuevas
-- (todas con ON DELETE CASCADE hacia buildings: borrar un servidor borra su estado, acciones, ajustes,
-- capacidades y notificaciones) y reconstruye audit_log solo para admitir tres tipos de evento nuevos.
-- «Nada de métricas inventadas»: todo estado guarda su measured_at (lo mide el connector).

-- Último estado medido por servidor y tipo (el connector lo reporta; solo se guarda el más reciente).
CREATE TABLE IF NOT EXISTS server_state (
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('updates','security','processes')),
  data        TEXT NOT NULL,                 -- JSON ya validado por el Worker (admin-protocol.ts)
  measured_at TEXT NOT NULL,
  PRIMARY KEY (building_id, kind)
);

-- Acciones pedidas por el administrador (lista cerrada; nada de shell libre). `summary` ≤ 300, sin secretos.
CREATE TABLE IF NOT EXISTS server_actions (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  action       TEXT NOT NULL CHECK (action IN ('updates.check','updates.apply','av.scan','reboot','proc.list','proc.signal')),
  args         TEXT,                         -- JSON o NULL
  status       TEXT NOT NULL CHECK (status IN ('pending','running','ok','failed','timeout','rejected')),
  requested_at TEXT NOT NULL,
  finished_at  TEXT,
  summary      TEXT
);
CREATE INDEX IF NOT EXISTS idx_server_actions_building ON server_actions(building_id, requested_at DESC);
-- Una sola acción viva por servidor (el 429 se decide con esto y una inserción condicionada).
CREATE INDEX IF NOT EXISTS idx_server_actions_live ON server_actions(building_id) WHERE status IN ('pending','running');

-- Ajustes del servidor. Sin fila = valores por defecto (actualización automática desactivada, 04:00).
CREATE TABLE IF NOT EXISTS server_settings (
  building_id      TEXT PRIMARY KEY REFERENCES buildings(id) ON DELETE CASCADE,
  auto_update      INTEGER NOT NULL DEFAULT 0 CHECK (auto_update IN (0,1)),
  auto_update_hour INTEGER NOT NULL DEFAULT 4 CHECK (auto_update_hour BETWEEN 0 AND 23)
);

-- Capacidades que declara el connector en `hello` (--allow-actions, gestor de paquetes, ClamAV).
CREATE TABLE IF NOT EXISTS server_capabilities (
  building_id     TEXT PRIMARY KEY REFERENCES buildings(id) ON DELETE CASCADE,
  allow_actions   INTEGER NOT NULL DEFAULT 0 CHECK (allow_actions IN (0,1)),
  package_manager TEXT CHECK (package_manager IS NULL OR package_manager IN ('apt','dnf','pacman')),
  clamav          INTEGER NOT NULL DEFAULT 0 CHECK (clamav IN (0,1)),
  updated_at      TEXT NOT NULL
);

-- Notificaciones (campanita). Solo las genera el Worker. Máx. 500 por servidor (lo aplica el Worker).
CREATE TABLE IF NOT EXISTS notifications (
  id          TEXT PRIMARY KEY,
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('updates.available','updates.applied','security.infected','security.scan_failed',
                                            'server.offline','server.online','server.reboot_required','action.failed')),
  severity    TEXT NOT NULL CHECK (severity IN ('info','warn','critical')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  read_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_building ON notifications(building_id, created_at DESC);

-- Auditoría: audit_log tiene un CHECK cerrado en `kind`, así que se reconstruye (como en 0005) con los
-- tipos nuevos action.request, action.result y settings.update. Las filas se copian tal cual (mismo orden
-- de rowid) y, sin FK, el registro sigue sobreviviendo al borrado del servidor.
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
                                                  'action.request','action.result','settings.update')),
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
