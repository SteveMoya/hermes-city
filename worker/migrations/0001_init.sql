-- Esquema inicial de agents.city (docs/IMPLEMENTATION.md §4, copiado tal cual)
-- + tabla building_metrics: §4 no tiene dónde guardar métricas y el PRD §9 exige measured_at.

CREATE TABLE worlds (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE buildings (
  id            TEXT PRIMARY KEY,
  world_id      TEXT NOT NULL REFERENCES worlds(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  host          TEXT,
  provider      TEXT,
  region        TEXT,
  os            TEXT,
  state         TEXT NOT NULL DEFAULT 'healthy'
                CHECK (state IN ('healthy','warning','critical','offline')),
  facade_color  TEXT NOT NULL DEFAULT '#35435F',
  accent_color  TEXT NOT NULL DEFAULT '#38BDF8',
  time_of_day   TEXT NOT NULL DEFAULT 'night' CHECK (time_of_day IN ('day','night')),
  position_x    REAL NOT NULL DEFAULT 0,
  position_z    REAL NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE floors (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL
               CHECK (kind IN ('infra','management','marketing','workspace','bar','disco','recreation')),
  position     INTEGER NOT NULL,
  capacity     INTEGER NOT NULL DEFAULT 3,
  decoration   TEXT
);

CREATE TABLE agents (
  id             TEXT PRIMARY KEY,
  floor_id       TEXT NOT NULL REFERENCES floors(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  role           TEXT,
  state          TEXT NOT NULL DEFAULT 'idle'
                 CHECK (state IN ('working','thinking','idle','error','offline')),
  model          TEXT,
  task           TEXT,
  sprite_pack    TEXT NOT NULL DEFAULT 'core',
  sprite_palette TEXT NOT NULL DEFAULT 'cobalt',
  tokens_today   INTEGER NOT NULL DEFAULT 0,
  last_seen_at   TEXT
);

CREATE TABLE connectors (
  id             TEXT PRIMARY KEY,
  building_id    TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL,
  version        TEXT,
  last_heartbeat TEXT,
  revoked_at     TEXT
);

CREATE TABLE agent_events (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,          -- state_change | task | token_usage | error
  payload    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE alerts (
  id          TEXT PRIMARY KEY,
  building_id TEXT REFERENCES buildings(id) ON DELETE CASCADE,
  agent_id    TEXT REFERENCES agents(id) ON DELETE CASCADE,
  rule        TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
  message     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE INDEX idx_floors_building  ON floors(building_id, position);
CREATE INDEX idx_agents_floor     ON agents(floor_id);
CREATE INDEX idx_events_agent     ON agent_events(agent_id, created_at DESC);
CREATE INDEX idx_alerts_open      ON alerts(created_at DESC) WHERE resolved_at IS NULL;

-- Métricas por servidor: histórico; la última fila (measured_at DESC) es Building.metrics.
-- Sin filas = "sin telemetría" (metrics: null), nunca un número inventado.
CREATE TABLE building_metrics (
  id           TEXT PRIMARY KEY,
  building_id  TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
  cpu          REAL NOT NULL,
  ram          REAL NOT NULL,
  disk         REAL NOT NULL,
  load         REAL NOT NULL,
  uptime_days  REAL NOT NULL,
  measured_at  TEXT NOT NULL
);

CREATE INDEX idx_metrics_building ON building_metrics(building_id, measured_at DESC);
