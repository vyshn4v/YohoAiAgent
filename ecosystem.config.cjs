// CommonJS (.cjs) is required because package.json sets "type": "module".
const prodEnv = {
  NODE_ENV: 'production',
  ENV_FILE: '.env.production',
};

module.exports = {
  apps: [
    {
      name: 'yoho-api',
      script: './dist/server.js',
      cwd: __dirname,
      exec_mode: 'fork', // Single process runs Express API + embedded BullMQ workers
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      kill_timeout: 10000,
      env: { ...prodEnv },
      env_production: { ...prodEnv },
    },
  ],
};
