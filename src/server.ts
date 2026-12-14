import express from 'express';
import cors from 'cors';
import { config, isWorkerDisabled } from './config/index.js';
import { corsOptions } from './http/corsConfig.js';
import { createChatRouter } from './http/routes/chatRoutes.js';
import { createSystemRouter } from './http/routes/systemRoutes.js';
import { initEnquiryTable } from './services/enquiryService.js';
import { closePgPool } from './services/pgVectorService.js';
import { redisClient } from './services/redisClient.js';
import { ActiveWorkers, startAllWorkers, stopAllWorkers } from './workers/index.js';

export const app = express();
if (config.trustProxy) {
  app.set('trust proxy', config.trustProxy);
}

app.use(cors(corsOptions));
app.use(express.json());
app.use(createSystemRouter());
app.use(createChatRouter());

let workers: ActiveWorkers | null = null;

// Initialize PostgreSQL schema and BullMQ background workers in non-test environments
if (process.env.NODE_ENV !== 'test') {
  void initEnquiryTable();
}

if (process.env.NODE_ENV !== 'test' && !isWorkerDisabled()) {
  try {
    workers = startAllWorkers();
    console.log('[Server] Background BullMQ email & enquiry workers started.');
  } catch (err: any) {
    console.warn('[Server] Could not initialize BullMQ workers (Redis may be offline):', err.message);
  }
}

if (process.env.NODE_ENV !== 'test') {
  const PORT = config.port;
  const server = app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🚀 Portfolio AI Agent Backend listening on port ${PORT}`);
    console.log(`📚 Swagger UI Docs: http://localhost:${PORT}/api/docs`);
    console.log(`📡 Endpoints:`);
    console.log(`   - POST /api/chat     (Send message to LangGraph agent)`);
    console.log(`   - GET  /api/health   (Check service connections)`);
    console.log(`   - POST /api/ingest   (Index resume PDF to pgvector)`);
    console.log(`   - GET  /api/enquiries(View scheduled leads)`);
    console.log(`=======================================================`);
  });

  const shutdown = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopAllWorkers(workers);
    await closePgPool().catch(() => {});
    await redisClient.quit().catch(() => {});
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
