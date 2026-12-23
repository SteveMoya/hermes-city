-- CrowdSec (connector v0.11.0): `crowdsec.install`, `crowdsec.refresh` y `crowdsec.enroll` entran en la
-- lista cerrada de acciones, y server_capabilities gana la capacidad `crowdsec` (apagada por defecto:
-- un connector anterior no la anuncia).
--
-- SQLite no permite alterar un CHECK, así que server_actions se reconstruye copiando las filas tal cual
-- (mismo orden de columnas), como en 0009, 0010, 0012 y 0016. La lista nueva es un superconjunto de la
-- anterior: no se pierde nada ni hace falta migrar datos. Ninguna otra tabla referencia server_actions,
-- así que el DROP no arrastra filas por cascada; la clave foránea hacia buildings (ON DELETE CASCADE) se
-- conserva igual. `args` de `crowdsec.enroll` solo guarda la clave REDACTADA (lo hace el Worker).

ALTER TABLE server_capabilities ADD COLUMN crowdsec INTEGER NOT NULL DEFAULT 0 CHECK (crowdsec IN (0,1));

DROP TABLE IF EXISTS server_actions_new;
CREATE TABLE server_actions_new (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  action       TEXT NOT NULL CHECK (action IN ('updates.check','updates.apply','av.scan','reboot','proc.list','proc.signal','connector.update','clamav.install','cache.clean','shutdown','crowdsec.install','crowdsec.refresh','crowdsec.enroll')),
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
