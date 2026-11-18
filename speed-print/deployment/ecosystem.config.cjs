const path = require('path');

module.exports = {
  apps: [
    {
      name: 'speed-print-backend',
      cwd: path.resolve(__dirname, '..'),
      script: './backend/src/server.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
      },
      kill_timeout: 12000,
      exp_backoff_restart_delay: 1000,
      max_restarts: 10,
      max_memory_restart: '1G',
    },
  ],
};

