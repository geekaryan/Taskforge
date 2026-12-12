import express from "express";
import { config } from "./config";
import { logger } from "./logger";
import { redis } from "./redis";
import { pool } from "./db";

const app = express();
app.use(express.json());

app.get("/ping", (_req, res) => {
  res.json({ pong: true });
});

app.get("/health", async (_req, res) => {
  logger.info("health check started");
  const checks: Record<string, "ok" | "down"> = { postgres: "ok", redis: "ok" };

  await Promise.all([
    pool.query("SELECT 1").catch((err) => {
      checks.postgres = "down";
      logger.warn({ err }, "PostgreSQL health check failed");
    }),
    redis.ping().catch((err) => {
      checks.redis = "down";
      logger.warn({ err }, "Redis health check failed");
    }),
  ]);

  const healthy = Object.values(checks).every((v) => v === "ok");
  res
    .status(healthy ? 200 : 503)
    .json({ status: healthy ? "ok" : "degraded", ...checks });
});

app.listen(config.port, () => {
  logger.info(`Server is running on port ${config.port}`);
});
