import { Redis } from "ioredis";
import { config } from "./config";
import { logger } from "./logger";

export const redis = new Redis(config.redisUrl, {
  maxRetriesPerRequest: 1,
  commandTimeout: 1000,
});

redis.on("error", (err) => {
  logger.error({ err }, "Redis error");
});
