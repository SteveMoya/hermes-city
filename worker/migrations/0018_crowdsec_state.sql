-- CrowdSec (connector v0.11.0): server_state admite el tipo `crowdsec` (alertas y decisiones medidas
-- por el connector con cscli). Solo administración: nunca entra en la proyección pública.
--
-- Mismo procedimiento que 0017: se reconstruye la tabla copiando las filas tal cual; la lista nueva es
-- un superconjunto de la anterior. server_state no tiene índices propios (su clave primaria es
-- (building_id, kind)) ni la referencia ninguna otra tabla; la FK hacia buildings (ON DELETE CASCADE)
-- se conserva igual.

DROP TABLE IF EXISTS server_state_new;
CREATE TABLE server_state_new (
  building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('updates','security','processes','crowdsec')),
  data        TEXT NOT NULL,                 -- JSON ya validado por el Worker (admin-protocol.ts)
  measured_at TEXT NOT NULL,
  PRIMARY KEY (building_id, kind)
);

INSERT INTO server_state_new (building_id, kind, data, measured_at)
  SELECT building_id, kind, data, measured_at FROM server_state;

DROP TABLE server_state;
ALTER TABLE server_state_new RENAME TO server_state;
