import { config } from "../config.js";

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const currentLevel = LEVELS[config.logLevel] ?? LEVELS.info;

const shouldLog = (level) => (LEVELS[level] ?? LEVELS.info) >= currentLevel;

const formatMeta = (meta) => {
  if (!meta || typeof meta !== "object" || Object.keys(meta).length === 0) {
    return "";
  }
  return ` ${JSON.stringify(meta)}`;
};

const write = (level, message, meta) => {
  if (!shouldLog(level)) {
    return;
  }
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}${formatMeta(meta)}`;
  if (level === "error") {
    console.error(line);
    return;
  }
  console.log(line);
};

export const logger = {
  debug: (message, meta) => write("debug", message, meta),
  info: (message, meta) => write("info", message, meta),
  warn: (message, meta) => write("warn", message, meta),
  error: (message, meta) => write("error", message, meta),
};
