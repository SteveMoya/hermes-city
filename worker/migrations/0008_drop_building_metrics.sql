-- Fase 6: las métricas ya no se guardan en D1 (el servidor las da en vivo y el Durable Object solo
-- conserva la última en memoria). Guardar una fila por latido agotaba el plan gratuito (lecturas y
-- escrituras diarias). Se elimina la tabla; no hay datos que migrar: cada medición se vuelve a recibir
-- con el siguiente latido del connector.
DROP INDEX IF EXISTS idx_metrics_building;
DROP TABLE IF EXISTS building_metrics;
