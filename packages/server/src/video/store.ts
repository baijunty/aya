/**
 * /v1/video 任务存储：与统计同库（better-sqlite3 同连接），重启不丢队列。
 * 生命周期：queued → processing → succeeded | failed | canceled。
 */
import type Database from 'better-sqlite3';

export type VideoTaskStatus = 'queued' | 'processing' | 'succeeded' | 'failed' | 'canceled';

export interface VideoTaskRow {
  id: string;
  status: VideoTaskStatus;
  model: string;
  backend: string;
  prompt: string;
  /** 生成规划快照（RenderPlan + 请求参数摘要），JSON 文本 */
  params: string;
  image_mode: string;
  format: string;
  image_path: string | null;
  out_path: string | null;
  out_size: number | null;
  progress: number;
  stage: string;
  error: string | null;
  key_id: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

const DDL = `
CREATE TABLE IF NOT EXISTS video_tasks(
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  model TEXT NOT NULL,
  backend TEXT NOT NULL,
  prompt TEXT NOT NULL,
  params TEXT NOT NULL,
  image_mode TEXT NOT NULL DEFAULT 'reference',
  format TEXT NOT NULL DEFAULT 'webm',
  image_path TEXT,
  out_path TEXT,
  out_size INT,
  progress INT NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  key_id TEXT,
  created_at INT NOT NULL,
  started_at INT,
  finished_at INT
);
CREATE INDEX IF NOT EXISTS idx_vt_status ON video_tasks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_vt_created ON video_tasks(created_at);
`;

export interface CreateTaskInput {
  id: string;
  model: string;
  backend: string;
  prompt: string;
  params: Record<string, unknown>;
  imageMode: string;
  format: string;
  imagePath?: string;
  keyId?: string;
}

const UPDATABLE = [
  'status', 'progress', 'stage', 'error', 'out_path', 'out_size', 'started_at', 'finished_at',
] as const;

export class VideoStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(DDL);
  }

  create(input: CreateTaskInput): void {
    this.db
      .prepare(
        `INSERT INTO video_tasks(id,status,model,backend,prompt,params,image_mode,format,image_path,key_id,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.id, 'queued', input.model, input.backend, input.prompt,
        JSON.stringify(input.params), input.imageMode, input.format,
        input.imagePath ?? null, input.keyId ?? null, Date.now(),
      );
  }

  get(id: string): VideoTaskRow | undefined {
    return this.db.prepare(`SELECT * FROM video_tasks WHERE id=?`).get(id) as VideoTaskRow | undefined;
  }

  list(opts: { limit?: number; offset?: number } = {}): VideoTaskRow[] {
    return this.db
      .prepare(`SELECT * FROM video_tasks ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
      .all(opts.limit ?? 50, opts.offset ?? 0) as VideoTaskRow[];
  }

  /** FIFO 取下一个排队任务 */
  nextQueued(): VideoTaskRow | undefined {
    return this.db
      .prepare(`SELECT * FROM video_tasks WHERE status='queued' ORDER BY created_at, id LIMIT 1`)
      .get() as VideoTaskRow | undefined;
  }

  countActive(): number {
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM video_tasks WHERE status IN ('queued','processing')`)
      .get() as { n: number };
    return r.n;
  }

  update(id: string, patch: Partial<Pick<VideoTaskRow, (typeof UPDATABLE)[number]>>): void {
    const keys = Object.keys(patch).filter((k) => (UPDATABLE as readonly string[]).includes(k));
    if (!keys.length) return;
    const sets = keys.map((k) => `${k}=?`).join(',');
    const vals = keys.map((k) => (patch as Record<string, unknown>)[k] ?? null);
    this.db.prepare(`UPDATE video_tasks SET ${sets} WHERE id=?`).run(...vals, id);
  }

  remove(id: string): void {
    this.db.prepare(`DELETE FROM video_tasks WHERE id=?`).run(id);
  }

  /** 重启恢复：上次进程死亡时进行中的任务无法续跑，统一落 failed */
  markInterrupted(): number {
    const r = this.db
      .prepare(
        `UPDATE video_tasks SET status='failed', error='interrupted by gateway restart', finished_at=?
         WHERE status IN ('queued','processing')`,
      )
      .run(Date.now());
    return r.changes;
  }

  /** 保留期清理：返回被删任务（调用方删文件） */
  purgeOlderThan(ts: number): VideoTaskRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM video_tasks WHERE created_at < ? AND status IN ('succeeded','failed','canceled')`)
      .all(ts) as VideoTaskRow[];
    if (rows.length) {
      this.db.prepare(`DELETE FROM video_tasks WHERE id IN (${rows.map(() => '?').join(',')})`).run(...rows.map((r) => r.id));
    }
    return rows;
  }
}
