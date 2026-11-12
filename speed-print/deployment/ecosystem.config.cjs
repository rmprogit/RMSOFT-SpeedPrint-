module.exports = {
  apps: [
    {
      name: 'speed-print-backend',
      script: './backend/src/server.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
      },
      max_memory_restart: '512M',
    },
  ],
};

