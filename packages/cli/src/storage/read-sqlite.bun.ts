import { constants, Database } from "bun:sqlite"
import { pathToFileURL } from "node:url"
import type { ReadonlyDb, ReadonlyMode } from "./read-sqlite"

export function openReadonly(path: string, mode?: ReadonlyMode): ReadonlyDb {
  const uri = mode ? pathToFileURL(path) : undefined
  if (uri && mode) uri.searchParams.set(mode, "1")
  const db = uri
    ? new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI)
    : new Database(path, { readonly: true })
  return {
    all: (sql, ...params) => db.query(sql).all(...(params as never[])) as unknown[],
    get: (sql, ...params) => (db.query(sql).get(...(params as never[])) ?? null) as unknown,
    close: () => db.close(),
  }
}
