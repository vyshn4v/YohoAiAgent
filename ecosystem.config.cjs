// CommonJS (.cjs) is required because package.json sets "type": "module".
const baseProdEnv = {
  NODE_ENV: 'production',
  ENV_FILE: '.env.production',
};

const apiProdEnv = {
  ...baseProdEnv,
  // Workers run in the dedicated yoho-workers process below.
  DISABLE_WORKER: 'true',
};

const sharedAppConfig = {
  cwd: __dirname,
  exec_mode: 'fork',
  instances: 1,
  autorestart: true,
  watch: false,
  max_memory_restart: '512M',
  kill_timeout: 10000,
};

module.exports = {
  apps: [
    {
      ...sharedAppConfig,
      name: 'yoho-api',
      script: './dist/server.js',
      env: { ...apiProdEnv },
      env_production: { ...apiProdEnv },
    },
    {
      ...sharedAppConfig,
      name: 'yoho-workers',
      script: './dist/workers/index.js',
      env: { ...baseProdEnv },
      env_production: { ...baseProdEnv },
    },
  ],
};
