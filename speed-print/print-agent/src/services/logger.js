const fs = require('fs');
const winston = require('winston');
const path = require('path');
const config = require('../config/agentConfig');

fs.mkdirSync(config.logsDir, { recursive: true });

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'speed-print-agent', agentCode: config.agentCode },
  transports: [
    new winston.transports.File({
      filename: path.join(config.logsDir, 'agent-error.log'),
      level: 'error',
      maxsize: 5 * 1024 * 1024,
      maxFiles: 5,
      tailable: true,
    }),
    new winston.transports.File({
      filename: path.join(config.logsDir, 'agent.log'),
      maxsize: 5 * 1024 * 1024,
      maxFiles: 5,
      tailable: true,
    }),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ level, message, timestamp, ...meta }) => {
          const rest = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
          return `${timestamp} [AGENT ${level}]: ${message}${rest}`;
        })
      ),
    }),
  ],
});

module.exports = logger;

