import pg from "pg";
import { config } from "./config";
import { logger } from "./logger";

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 2000,
});

pool.on("error", (err) => {
  logger.error({ err }, "PostgreSQL pool error");
});
