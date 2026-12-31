import fs from "node:fs";
import path from "node:path";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
} from "../../functions/_shared/syncService";

export interface NodeSqliteD1 extends D1DatabaseLike {
  execSql: (sql: string) => void;
  close: () => void;
}

const SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_groups (
  group_id TEXT PRIMARY KEY,
  history_json TEXT NOT NULL DEFAULT '[]',
  saved_json TEXT NOT NULL DEFAULT '[]',
  paired INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_codes (
  code TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`;

export async function createNodeSqliteD1(
  dbPath: string
): Promise<NodeSqliteD1> {
  const { DatabaseSync } = await import("node:sqlite");
  const resolved = path.resolve(dbPath);
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const db = new DatabaseSync(dbPath === ":memory:" ? ":memory:" : resolved);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  db.exec(SYNC_SCHEMA_SQL);

  const makeStatement = (
    sql: string,
    boundParams: unknown[]
  ): D1PreparedStatementLike => ({
    bind(...values: unknown[]): D1PreparedStatementLike {
      return makeStatement(sql, values);
    },
    async first<T = Record<string, unknown>>(
      colName?: string
    ): Promise<T | null> {
      const stmt = db.prepare(sql);
      const normalized = boundParams.map((v) =>
        v === undefined ? null : v
      ) as any[];
      const row = stmt.get(...normalized) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) {
        return (row[colName] as T | undefined) ?? null;
      }
      return row as T;
    },
    async run(): Promise<{ success: boolean; meta?: unknown }> {
      const stmt = db.prepare(sql);
      const normalized = boundParams.map((v) =>
        v === undefined ? null : v
      ) as any[];
      const info = stmt.run(...normalized);
      return {
        success: true,
        meta: {
          changes: Number(info.changes ?? 0),
          last_row_id: Number(info.lastInsertRowid ?? 0),
        },
      };
    },
    async all<T = Record<string, unknown>>(): Promise<{ results?: T[] }> {
      const stmt = db.prepare(sql);
      const normalized = boundParams.map((v) =>
        v === undefined ? null : v
      ) as any[];
      const rows = stmt.all(...normalized) as T[];
      return { results: Array.isArray(rows) ? rows : [] };
    },
  });

  return {
    prepare(query: string): D1PreparedStatementLike {
      return makeStatement(query, []);
    },
    execSql(sql: string): void {
      db.exec(sql);
    },
    close(): void {
      db.close();
    },
  };
}
