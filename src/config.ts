import "dotenv/config";

declare const process: {
  env: Record<string, string | undefined>;
};

function required(variableName: string): string {
  const value = process.env[variableName];
  if (!value) {
    throw new Error(`Missing required environment variable: ${variableName}`);
  }
  return value;
}

const port = Number(process.env.PORT) || 3000;
if (!Number.isInteger(port) || port <= 0) {
  throw new Error(`Invalid PORT value: ${process.env.PORT}`);
}

export const config = {
  port,
  redisUrl: required("REDIS_URL"),
  databaseUrl: required("DATABASE_URL"),
  logLevel: process.env.LOG_LEVEL || "info",
};
