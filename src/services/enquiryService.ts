import { getPgPool } from './pgVectorService.js';
import { createNodeLogger } from '../utils/nodeLogger.js';

export interface EnquiryRecord {
  id: string;
  name: string;
  email: string;
  phone: string;
  reason: string;
  status: string;
  createdAt: string;
}

let tableReady = false;
let initPromise: Promise<boolean> | null = null;

/**
 * Resets cached table initialization state (used in isolated tests).
 */
export function resetEnquiryTableState(): void {
  tableReady = false;
  initPromise = null;
}

/**
 * Ensures the enquiries table and its indexes exist in PostgreSQL.
 * Safe to call on every startup — uses CREATE IF NOT EXISTS.
 */
export async function initEnquiryTable(): Promise<boolean> {
  const p = getPgPool();
  try {
    await p.query(`
      CREATE TABLE IF NOT EXISTS enquiries (
        id         UUID PRIMARY KEY,
        name       TEXT        NOT NULL,
        email      TEXT        NOT NULL,
        phone      TEXT        NOT NULL,
        reason     TEXT        NOT NULL,
        status     VARCHAR(50) NOT NULL DEFAULT 'confirmed',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);
    await p.query(`
      CREATE INDEX IF NOT EXISTS enquiries_created_at_idx ON enquiries (created_at DESC);
    `);
    await p.query(`
      CREATE INDEX IF NOT EXISTS enquiries_email_idx ON enquiries (email);
    `);
    tableReady = true;
    return true;
  } catch (error: any) {
    tableReady = false;
    createNodeLogger('EnquiryService').warn('Could not initialize enquiries table', {
      error: error.message,
    });
    return false;
  }
}

async function ensureEnquiryTable(): Promise<void> {
  if (tableReady) return;
  if (!initPromise) {
    initPromise = initEnquiryTable().finally(() => {
      initPromise = null;
    });
  }
  const ok = await initPromise;
  if (!ok) {
    throw new Error('Could not initialize enquiries table in PostgreSQL.');
  }
}

/**
 * Persists a confirmed enquiry. Idempotent — a duplicate ID is silently ignored.
 */
export async function saveEnquiry(record: EnquiryRecord): Promise<void> {
  await ensureEnquiryTable();
  const p = getPgPool();
  await p.query(
    `INSERT INTO enquiries (id, name, email, phone, reason, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING`,
    [record.id, record.name, record.email, record.phone, record.reason, record.status, record.createdAt]
  );
}

/**
 * Returns a paginated list of enquiries ordered newest first, plus the total count.
 */
export async function listEnquiries(
  page: number,
  limit: number
): Promise<{ enquiries: EnquiryRecord[]; total: number }> {
  await ensureEnquiryTable();
  const p = getPgPool();
  const offset = (page - 1) * limit;
  const [countResult, rowsResult] = await Promise.all([
    p.query<{ total: number }>('SELECT COUNT(*)::int AS total FROM enquiries'),
    p.query<any>(
      `SELECT id,
              name,
              email,
              phone,
              reason,
              status,
              created_at AS "createdAt"
       FROM   enquiries
       ORDER  BY created_at DESC
       LIMIT  $1 OFFSET $2`,
      [limit, offset]
    ),
  ]);
  return {
    total: countResult.rows[0]?.total ?? 0,
    enquiries: rowsResult.rows.map((row: any) => ({
      ...row,
      createdAt:
        row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    })),
  };
}
