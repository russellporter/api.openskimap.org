import { Pool } from "pg"

import * as Config from "./Config.ts"
import { runMigrations } from "./migrations.ts"
import { Repository } from "./Repository.ts"

export default async function getRepository(databaseName?: string): Promise<Repository> {
  const pool = new Pool({
    host: Config.postgres.host,
    user: Config.postgres.user,
    password: Config.postgres.password,
    database: databaseName ?? Config.postgres.database,
    port: Config.postgres.port,
    max: 20,
  })

  try {
    await runMigrations(pool)
  } catch (error) {
    await pool.end()
    throw error
  }

  return new Repository(pool)
}
