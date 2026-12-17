-- Permisos del connector desde el panel. NO toca datos existentes: añade columnas a
-- server_capabilities (los connectors anteriores quedan como «no gestionados») y reconstruye audit_log y
-- notifications para admitir los tipos `permission.update` y `permission.changed`. Las listas nuevas son
-- un superconjunto de las anteriores y las filas se copian tal cual.

ALTER TABLE server_capabilities ADD COLUMN managed INTEGER NOT NULL DEFAULT 0 CHECK (managed IN (0,1));
ALTER TABLE server_capabilities ADD COLUMN allow_pty INTEGER NOT NULL DEFAULT 0 CHECK (allow_pty IN (0,1));
-- Array JSON de rutas absolutas; ["/"] = todo el sistema.
ALTER TABLE server_capabilities ADD COLUMN file_roots TEXT NOT NULL DEFAULT '[]';
ALTER TABLE server_capabilities ADD COLUMN files_write INTEGER NOT NULL DEFAULT 0 CHECK (files_write IN (0,1));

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
                                                  'permission.update')),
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

DROP TABLE IF EXISTS notifications_new;
CREATE TABLE notifications_new (
  id          TEXT PRIMARY KEY,
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('updates.available','updates.applied','security.infected','security.scan_failed',
                                            'server.offline','server.online','server.reboot_required','action.failed',
                                            'permission.changed')),
  severity    TEXT NOT NULL CHECK (severity IN ('info','warn','critical')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  read_at     TEXT
);

INSERT INTO notifications_new (id, building_id, kind, severity, title, body, created_at, read_at)
  SELECT id, building_id, kind, severity, title, body, created_at, read_at FROM notifications ORDER BY rowid;

DROP TABLE notifications;
ALTER TABLE notifications_new RENAME TO notifications;
CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_building ON notifications(building_id, created_at DESC);
