-- Apagado: `shutdown` entra en la lista cerrada de acciones (connector v0.11.0).
--
-- SQLite no permite alterar un CHECK, así que la tabla se reconstruye copiando las filas tal cual
-- (mismo orden de columnas), como en 0009, 0010 y 0012. Las filas ya guardadas siguen siendo válidas:
-- la lista nueva es un superconjunto de la anterior y no se pierde nada ni hace falta migrar datos.
-- Ninguna otra tabla referencia server_actions, así que el DROP no arrastra filas por cascada; la
-- clave foránea hacia buildings (ON DELETE CASCADE) se conserva igual.

CREATE TABLE server_actions_new (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  action       TEXT NOT NULL CHECK (action IN ('updates.check','updates.apply','av.scan','reboot','proc.list','proc.signal','connector.update','clamav.install','cache.clean','shutdown')),
  args         TEXT,
  status       TEXT NOT NULL CHECK (status IN ('pending','running','ok','failed','timeout','rejected')),
  requested_at TEXT NOT NULL,
  finished_at  TEXT,
  summary      TEXT
);

INSERT INTO server_actions_new (id, building_id, action, args, status, requested_at, finished_at, summary)
  SELECT id, building_id, action, args, status, requested_at, finished_at, summary FROM server_actions;

DROP TABLE server_actions;
ALTER TABLE server_actions_new RENAME TO server_actions;

CREATE INDEX IF NOT EXISTS idx_server_actions_building ON server_actions(building_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_server_actions_live ON server_actions(building_id) WHERE status IN ('pending','running');
