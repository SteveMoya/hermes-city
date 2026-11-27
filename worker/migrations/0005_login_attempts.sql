-- Fase 4 (login de administrador, vista pública). Tres cambios compatibles hacia atrás.

-- 1) Intentos de login por IP. Solo se guarda un HMAC de la IP (nunca la IP). Ventana fija de
--    15 min desde el primer fallo; 5 fallos bloquean hasta que la ventana termina. El acierto
--    borra la fila. Sin FK: no depende de ninguna otra tabla.
CREATE TABLE login_attempts (
  ip_hash      TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,           -- ms Unix del primer fallo de la ventana
  failures     INTEGER NOT NULL CHECK (failures >= 0)
);

-- 2) Estilo arquitectónico del edificio (BuildingSkin.style). NULL = lo elige la escena.
ALTER TABLE buildings ADD COLUMN style TEXT
  CHECK (style IS NULL OR style IN ('glass','brick','artdeco','datacenter','neon','eco','classic'));

-- 3) Auditoría de sesiones: audit_log tenía un CHECK cerrado en `kind`, así que se reconstruye la
--    tabla con los tipos nuevos (auth.login, auth.fail, auth.logout, auth.lockout y building.delete).
--    Las filas existentes se copian tal cual (mismo orden de rowid); sin FK, el registro sigue
--    sobreviviendo al borrado del servidor. Los eventos de sesión usan building_id = '_auth'.
CREATE TABLE audit_log_new (
  id                TEXT PRIMARY KEY,
  building_id       TEXT NOT NULL,
  session_id        TEXT,
  actor             TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('terminal.open','terminal.close','command',
                                                  'connector.register','connector.revoke','terminal.toggle',
                                                  'auth.login','auth.fail','auth.logout','auth.lockout',
                                                  'building.delete')),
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
CREATE INDEX idx_audit_building ON audit_log(building_id, created_at DESC);
