-- Colaboración entre servidores (parte B). NO toca datos existentes: solo añade columnas que nacen nulas y una
-- tabla nueva. No reconstruye audit_log: el interruptor se audita como permission.update y las delegaciones
-- como task.create y task.cancel.

-- Interruptor «Colaboración» por servidor (apagado si no hay fila). Tabla propia y no columna de buildings:
-- la ingesta y el seed reescriben buildings. Borrar el servidor borra su interruptor.
CREATE TABLE building_collaboration (
  building_id TEXT PRIMARY KEY REFERENCES buildings(id) ON DELETE CASCADE,
  enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Servidor desde el que delega una clave con el alcance tasks:delegate (lo fija una persona al crearla).
-- Borrar ese servidor deja la clave sin origen: ya no puede delegar.
ALTER TABLE agent_keys ADD COLUMN origin_building_id TEXT REFERENCES buildings(id) ON DELETE SET NULL;

-- Origen de una tarea delegada (NULL = la envió una persona desde el panel). Sin FK a propósito: la tarea
-- conserva de dónde vino aunque el servidor de origen o la clave se borren.
ALTER TABLE agent_tasks ADD COLUMN origin_building_id TEXT;
ALTER TABLE agent_tasks ADD COLUMN origin_key_id TEXT;
CREATE INDEX IF NOT EXISTS idx_agent_tasks_origin ON agent_tasks(origin_building_id, created_at DESC);
