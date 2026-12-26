-- Pestaña «Agentes»: admite los runtimes 'claude' (Claude Code) y 'codex' además de hermes, opencode y antigravity.
--
-- NO reconstruye la tabla agents. En D1 las claves foráneas están activas: un DROP TABLE agents ejecuta un
-- DELETE implícito que borraría en cascada agent_events y alerts (ON DELETE CASCADE). En su lugar se cambia
-- solo la columna, sin tocar las filas:
--   1. columna nueva con el CHECK ampliado (mismo tipo, NOT NULL y valor por defecto),
--   2. copia del valor de cada fila,
--   3. DROP COLUMN de la antigua: SQLite lo permite porque runtime no está indexada, no es clave, no la usa
--      ninguna vista, disparador, FK ni CHECK de tabla (su único CHECK es el suyo propio, de columna),
--   4. RENAME de la nueva al nombre de siempre: queda la última columna, como antes.
-- Ninguno de estos pasos borra filas, así que no se dispara ninguna cascada.

ALTER TABLE agents ADD COLUMN runtime_new TEXT NOT NULL DEFAULT 'hermes'
  CHECK (runtime_new IN ('hermes','opencode','antigravity','claude','codex'));
UPDATE agents SET runtime_new = runtime;
ALTER TABLE agents DROP COLUMN runtime;
ALTER TABLE agents RENAME COLUMN runtime_new TO runtime;
