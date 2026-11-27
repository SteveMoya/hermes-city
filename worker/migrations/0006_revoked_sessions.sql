-- Fase 4 (T18, aviso 2): cerrar sesión debe invalidar la cookie en el SERVIDOR. La sesión es una
-- cookie firmada sin estado; al cerrar sesión se anota su `sid` aquí hasta su caducidad y el
-- middleware de autorización rechaza cualquier cookie cuyo `sid` figure. Una cookie robada deja
-- de valer en el momento del logout. Las filas vencidas (exp pasado) se podan en cada logout.
-- Sin FK: no depende de ninguna otra tabla.
CREATE TABLE revoked_sessions (
  sid TEXT PRIMARY KEY,
  exp INTEGER NOT NULL          -- segundos Unix: cuándo caduca la cookie (después la fila sobra)
);
