// Tareas a agentes en D1 (tabla agent_tasks, migración 0014). Título e instrucciones van cifrados juntos
// (spec_*: JSON {title, body}) y la respuesta también (result_*: JSON {result, error}), con AES-GCM y un
// AAD que ata cada cifrado a su columna, su tarea y su servidor: copiado a otra fila o a otra columna no
// se abre. Perfil, estado y horas quedan en claro para poder filtrar.
import { isTerminalTask, TASK_LIMITS, TASK_STATUSES, type AgentTask, type TaskStatus } from "../../src/lib/tasks-protocol";
import { openText, sealText } from "./crypto";

type SealedColumn = "spec" | "result";

/** Texto que se sirve si un cifrado no se puede abrir (otra clave o fila manipulada). */
export const UNREADABLE_TASK = "⚠ ilegible (clave distinta o registro manipulado)";

export function taskAad(column: SealedColumn, id: string, buildingId: string): string {
  return `agents-city/task/v1|${column}|${id}|${buildingId}`;
}

/** Fila tal como está en D1. */
export interface TaskRow {
  id: string;
  building_id: string;
  profile: string;
  status: TaskStatus;
  kanban_id: string | null;
  spec_ciphertext: string;
  spec_iv: string;
  result_ciphertext: string | null;
  result_iv: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  origin_building_id: string | null;
  origin_key_id: string | null;
}

export interface NewTask {
  id: string;
  buildingId: string;
  profile: string;
  title: string;
  body: string;
  createdBy: string;
  at: string;
  /** Delegada por un agente (parte B): servidor y clave de origen. */
  origin?: { buildingId: string; keyId: string };
}

export interface TaskSpec {
  title: string;
  body: string;
}

/** Cambio de estado ya decidido por `nextTaskStatus` (o por el Worker: cancelar, fallar). */
export interface TaskChange {
  status: TaskStatus;
  at: string;
  kanbanId?: string;
  result?: string;
  error?: string;
}

const LIVE_EXCLUDED = TASK_STATUSES.filter((s) => isTerminalTask(s));
const TERMINAL_SQL = LIVE_EXCLUDED.map((s) => `'${s}'`).join(",");
const COLUMNS =
  "id, building_id, profile, status, kanban_id, spec_ciphertext, spec_iv, result_ciphertext, result_iv, created_by, created_at, updated_at, finished_at, origin_building_id, origin_key_id";

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

export class D1TaskRepository {
  constructor(
    private readonly db: D1Database,
    private readonly key: CryptoKey,
  ) {}

  async insert(task: NewTask): Promise<AgentTask> {
    const sealed = await sealText(this.key, JSON.stringify({ title: task.title, body: task.body }), taskAad("spec", task.id, task.buildingId));
    await this.db
      .prepare(
        `INSERT INTO agent_tasks (id, building_id, profile, status, spec_ciphertext, spec_iv, created_by, created_at, updated_at, origin_building_id, origin_key_id)
         VALUES (?, ?, ?, 'sending', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(task.id, task.buildingId, task.profile, sealed.ciphertext, sealed.iv, task.createdBy, task.at, task.at, task.origin?.buildingId ?? null, task.origin?.keyId ?? null)
      .run();
    return {
      id: task.id,
      buildingId: task.buildingId,
      profile: task.profile,
      title: task.title,
      body: task.body,
      status: "sending",
      result: null,
      error: null,
      kanbanId: null,
      createdAt: task.at,
      updatedAt: task.at,
      finishedAt: null,
      originBuildingId: task.origin?.buildingId ?? null,
    };
  }

  /** Fila en bruto; siempre por id Y servidor, para que nadie toque las tareas de otro. */
  async row(buildingId: string, id: string): Promise<TaskRow | null> {
    return (await this.db.prepare(`SELECT ${COLUMNS} FROM agent_tasks WHERE id = ? AND building_id = ?`).bind(id, buildingId).first<TaskRow>()) ?? null;
  }

  async get(buildingId: string, id: string): Promise<AgentTask | null> {
    const found = await this.row(buildingId, id);
    return found ? this.open(found) : null;
  }

  async list(buildingId: string, limit: number): Promise<AgentTask[]> {
    const result = await this.db
      .prepare(`SELECT ${COLUMNS} FROM agent_tasks WHERE building_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .bind(buildingId, limit)
      .all<TaskRow>();
    return Promise.all(result.results.map((r) => this.open(r)));
  }

  async countLive(buildingId: string): Promise<number> {
    const found = await this.db.prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE building_id = ? AND status NOT IN (${TERMINAL_SQL})`).bind(buildingId).first<{ n: number }>();
    return found?.n ?? 0;
  }

  /** Tarea delegada desde `originId`, en cualquier destino (parte B): el origen solo ve las suyas. */
  async rowFromOrigin(originId: string, id: string): Promise<TaskRow | null> {
    return (await this.db.prepare(`SELECT ${COLUMNS} FROM agent_tasks WHERE id = ? AND origin_building_id = ?`).bind(id, originId).first<TaskRow>()) ?? null;
  }

  /** Delegaciones sin terminar que salieron de `originId`. */
  async countLiveFromOrigin(originId: string): Promise<number> {
    const found = await this.db.prepare(`SELECT COUNT(*) AS n FROM agent_tasks WHERE origin_building_id = ? AND status NOT IN (${TERMINAL_SQL})`).bind(originId).first<{ n: number }>();
    return found?.n ?? 0;
  }

  /** Delegaciones que salieron de `originId` desde `sinceIso` (terminadas o no). */
  async countFromOriginSince(originId: string, sinceIso: string): Promise<number> {
    const found = await this.db.prepare("SELECT COUNT(*) AS n FROM agent_tasks WHERE origin_building_id = ? AND created_at >= ?").bind(originId, sinceIso).first<{ n: number }>();
    return found?.n ?? 0;
  }

  /** Delegaciones aún sin confirmar por el connector que salen de o llegan a `buildingId` (al apagar «Colaboración»). */
  async unsentDelegations(buildingId: string): Promise<TaskRow[]> {
    const result = await this.db
      .prepare(`SELECT ${COLUMNS} FROM agent_tasks WHERE status = 'sending' AND origin_building_id IS NOT NULL AND (building_id = ? OR origin_building_id = ?) ORDER BY created_at, rowid`)
      .bind(buildingId, buildingId)
      .all<TaskRow>();
    return result.results;
  }

  /** Filas en los estados dados (reenvío al reconectar, fallo al apagar «Tareas»). */
  async inStatus(buildingId: string, statuses: readonly TaskStatus[]): Promise<TaskRow[]> {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(",");
    const result = await this.db
      .prepare(`SELECT ${COLUMNS} FROM agent_tasks WHERE building_id = ? AND status IN (${marks}) ORDER BY created_at, rowid`)
      .bind(buildingId, ...statuses)
      .all<TaskRow>();
    return result.results;
  }

  /** Título e instrucciones descifrados; null si el cifrado no se abre. */
  async spec(row: TaskRow): Promise<TaskSpec | null> {
    const plain = await openText(this.key, { ciphertext: row.spec_ciphertext, iv: row.spec_iv }, taskAad("spec", row.id, row.building_id));
    const parsed = parseJsonObject(plain);
    const title = textOrNull(parsed?.["title"]);
    const body = textOrNull(parsed?.["body"]);
    return title !== null && body !== null ? { title, body } : null;
  }

  /**
   * Aplica un cambio SOLO si la fila sigue en el estado leído (una carrera entre la ruta y el connector no pisa
   * nada). Resultado y error se guardan juntos: lo que no venga se conserva. false si no cambió.
   */
  async change(row: TaskRow, change: TaskChange): Promise<boolean> {
    let ciphertext = row.result_ciphertext;
    let iv = row.result_iv;
    if (change.result !== undefined || change.error !== undefined) {
      const previous = await this.openResult(row);
      const merged = {
        result: change.result !== undefined ? change.result.slice(0, TASK_LIMITS.resultMax) : previous.result,
        error: change.error !== undefined ? change.error.slice(0, TASK_LIMITS.errorMax) : previous.error,
      };
      const sealed = await sealText(this.key, JSON.stringify(merged), taskAad("result", row.id, row.building_id));
      ciphertext = sealed.ciphertext;
      iv = sealed.iv;
    }
    const finishedAt = isTerminalTask(change.status) ? change.at : null;
    const result = await this.db
      .prepare(`UPDATE agent_tasks SET status = ?, kanban_id = ?, result_ciphertext = ?, result_iv = ?, updated_at = ?, finished_at = ? WHERE id = ? AND building_id = ? AND status = ?`)
      .bind(change.status, change.kanbanId ?? row.kanban_id, ciphertext, iv, change.at, finishedAt, row.id, row.building_id, row.status)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  /** Retención: borra las terminadas de ese servidor más allá de las `keep` más recientes. */
  async prune(buildingId: string, keep: number = TASK_LIMITS.keepFinished): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM agent_tasks WHERE building_id = ? AND finished_at IS NOT NULL AND id NOT IN (
           SELECT id FROM agent_tasks WHERE building_id = ? AND finished_at IS NOT NULL ORDER BY finished_at DESC, rowid DESC LIMIT ?)`,
      )
      .bind(buildingId, buildingId, keep)
      .run();
  }

  private async openResult(row: TaskRow): Promise<{ result: string | null; error: string | null }> {
    if (row.result_ciphertext === null || row.result_iv === null) return { result: null, error: null };
    const plain = await openText(this.key, { ciphertext: row.result_ciphertext, iv: row.result_iv }, taskAad("result", row.id, row.building_id));
    const parsed = parseJsonObject(plain);
    if (!parsed) return { result: null, error: UNREADABLE_TASK };
    return { result: textOrNull(parsed["result"]), error: textOrNull(parsed["error"]) };
  }

  /** Fila → tarea del panel, descifrada. Un cifrado que no se abre se sirve como ilegible, nunca se inventa. */
  async open(row: TaskRow): Promise<AgentTask> {
    const spec = await this.spec(row);
    const { result, error } = await this.openResult(row);
    return {
      id: row.id,
      buildingId: row.building_id,
      profile: row.profile,
      title: spec?.title ?? UNREADABLE_TASK,
      body: spec?.body ?? "",
      status: row.status,
      result,
      error,
      kanbanId: row.kanban_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
      originBuildingId: row.origin_building_id,
    };
  }
}
