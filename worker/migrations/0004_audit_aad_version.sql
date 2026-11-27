-- T10 (aviso A6 del verificador T9): versión del AAD con que se selló el detalle de cada fila
-- de audit_log. Las filas ya escritas (producción) usan el AAD v1 (id, servidor, tipo y hora):
-- el DEFAULT 1 las deja como están y se siguen descifrando. Las filas nuevas se escriben con
-- aad_version = 2, cuyo AAD ata además actor, sesión y modo (manipularlos las vuelve ilegibles).
-- Compatible hacia atrás: solo añade una columna con valor por defecto; no reescribe filas.
-- Sin CHECK a propósito: una versión futura no exigirá reconstruir la tabla, y el Worker no
-- abre ninguna versión que no conozca (devuelve "detalle ilegible").
ALTER TABLE audit_log ADD COLUMN aad_version INTEGER NOT NULL DEFAULT 1;
