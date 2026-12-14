import fs from 'fs';
import path from 'path';
import { PDFParse } from 'pdf-parse';
import { generateTextEmbedding } from '../services/embeddingService.js';
import {
  initPgVectorTable,
  replaceResumeChunks,
  ChunkInput,
  closePgPool,
} from '../services/pgVectorService.js';

export function parseArgs(argv: string[]): { filePath: string } {
  const fileArgIndex = argv.indexOf('--file');
  if (fileArgIndex !== -1 && argv[fileArgIndex + 1]) {
    return { filePath: path.resolve(process.cwd(), argv[fileArgIndex + 1]) };
  }
  return { filePath: path.resolve(process.cwd(), 'data/resume.pdf') };
}

let ingestInFlight: Promise<{ success: boolean; count: number; message: string }> | null = null;

/**
 * Extracts raw text from a PDF buffer using PDFParse.
 */
export async function extractPdfText(buffer: Buffer): Promise<{ text: string; pages: number }> {
  const parser = new PDFParse({ data: buffer });
  try {
    const textResult = await parser.getText();
    const info = await parser.getInfo();
    return {
      text: typeof textResult === 'string' ? textResult : (textResult as any)?.text || '',
      pages: (info as any)?.numPages || 1,
    };
  } finally {
    await (parser as any).destroy?.().catch(() => {});
  }
}

const DEFAULT_MAX_CHUNK_CHARS = 500;

function splitLongSegment(segment: string, maxChars: number): string[] {
  if (segment.length <= maxChars) return [segment];
  const parts: string[] = [];
  let remaining = segment.trim();

  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf('. ', maxChars);
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = remaining.lastIndexOf(' ', maxChars);
    }
    if (cut <= 0) {
      cut = maxChars;
    } else if (remaining[cut] === '.') {
      cut += 1;
    }
    parts.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }

  if (remaining) parts.push(remaining);
  return parts;
}

function splitSectionContent(content: string, maxChars: number): string[] {
  const trimmed = content.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const units = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => splitLongSegment(line, maxChars));

  const subChunks: string[] = [];
  let buffer = '';

  for (const unit of units) {
    const candidate = buffer ? `${buffer}\n${unit}` : unit;
    if (candidate.length > maxChars && buffer) {
      subChunks.push(buffer);
      buffer = unit;
    } else {
      buffer = candidate;
    }
  }

  if (buffer) {
    subChunks.push(buffer);
  }
  return subChunks;
}

/**
 * Splits raw resume text into compact semantic chunks bounded by maxChunkChars
 * so pgvector retrieval stays focused and minimizes prompt token consumption.
 */
export function chunkResumeText(
  text: string,
  maxChunkChars = DEFAULT_MAX_CHUNK_CHARS
): Array<{ title: string; content: string }> {
  if (!Number.isFinite(maxChunkChars) || maxChunkChars < 50) {
    throw new Error('maxChunkChars must be at least 50.');
  }

  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  // Common resume section headers
  const sectionHeaders = [
    'SUMMARY',
    'PROFESSIONAL SUMMARY',
    'EXPERIENCE',
    'WORK EXPERIENCE',
    'PROJECTS',
    'TECHNICAL SKILLS',
    'SKILLS',
    'EDUCATION',
    'CERTIFICATIONS',
    'LANGUAGES',
    'CONTACT',
  ];

  const lines = normalized.split('\n');
  const rawSections: Array<{ title: string; content: string }> = [];
  let currentTitle = 'Overview';
  let currentLines: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();

    const matchedHeader = sectionHeaders.find(
      (h) => upper === h || upper === `${h}:` || upper.startsWith(`${h} —`) || upper.startsWith(`${h} -`)
    );

    if (matchedHeader) {
      if (currentLines.length > 0) {
        rawSections.push({
          title: currentTitle,
          content: currentLines.join('\n').trim(),
        });
        currentLines = [];
      }
      currentTitle = matchedHeader;
    } else if (trimmed) {
      currentLines.push(trimmed);
    }
  }

  if (currentLines.length > 0) {
    rawSections.push({
      title: currentTitle,
      content: currentLines.join('\n').trim(),
    });
  }

  const compactChunks: Array<{ title: string; content: string }> = [];
  for (const section of rawSections) {
    const parts = splitSectionContent(section.content, maxChunkChars);
    const isUntitledMulti = section.title === 'Overview' && rawSections.length === 1 && parts.length > 1;
    parts.forEach((part, idx) => {
      compactChunks.push({
        title: isUntitledMulti ? `Resume Section ${idx + 1}` : section.title,
        content: part,
      });
    });
  }

  return compactChunks;
}

/**
 * Main PDF Ingestion runner (serialized in-process so concurrent calls do not race on index/replace).
 */
export async function ingestResumePdf(customPath?: string): Promise<{ success: boolean; count: number; message: string }> {
  const run = (ingestInFlight ?? Promise.resolve()).then(() => runIngestResumePdf(customPath));
  ingestInFlight = run.catch(() => ({ success: false, count: 0, message: 'Ingestion failed' }));
  try {
    return await run;
  } finally {
    if (ingestInFlight === run) {
      ingestInFlight = null;
    }
  }
}

async function runIngestResumePdf(customPath?: string): Promise<{ success: boolean; count: number; message: string }> {
  const hasCliFile = process.argv.includes('--file');
  let targetPath = customPath || parseArgs(process.argv).filePath;

  if (!customPath && !hasCliFile && !fs.existsSync(targetPath) && process.env.RESUME_PDF_PATH) {
    targetPath = path.resolve(process.cwd(), process.env.RESUME_PDF_PATH);
  }

  console.log(`=======================================================`);
  console.log(`📄 Resume PDF Ingestion Pipeline`);
  console.log(`🔍 Checking path: ${targetPath}`);
  console.log(`=======================================================`);

  if (!fs.existsSync(targetPath)) {
    const message = `No resume PDF found at '${targetPath}'. Please place your resume file at 'data/resume.pdf' and run 'npm run ingest:pdf'.`;
    console.warn(`[Resume Ingest Warning] ${message}`);
    return { success: false, count: 0, message };
  }

  try {
    const buffer = fs.readFileSync(targetPath);
    const pdfData = await extractPdfText(buffer);
    const rawText = pdfData.text || '';

    if (!rawText.trim()) {
      const message = `PDF at '${targetPath}' contains no readable text.`;
      console.warn(`[Resume Ingest Warning] ${message}`);
      return { success: false, count: 0, message };
    }

    console.log(`📖 Extracted ${pdfData.pages} page(s) and ${rawText.length} characters.`);
    const textChunks = chunkResumeText(rawText);
    console.log(`🧩 Segmented into ${textChunks.length} logical chunk(s).`);

    // Ensure table & pgvector extension exist BEFORE spending Gemini embedding API calls
    const tableReady = await initPgVectorTable();
    if (!tableReady) {
      return {
        success: false,
        count: 0,
        message: 'Could not initialize PostgreSQL resume_chunks table (ensure the pgvector extension is installed).',
      };
    }

    // Generate vector embeddings using gemini-embedding-2
    console.log(`🧠 Generating vector embeddings using gemini-embedding-2...`);
    const chunkInputs: ChunkInput[] = [];

    for (let i = 0; i < textChunks.length; i++) {
      const c = textChunks[i];
      const embedding = await generateTextEmbedding(`${c.title}\n${c.content}`);
      chunkInputs.push({
        chunkIndex: i,
        title: c.title,
        content: c.content,
        embedding,
        metadata: {
          source: path.basename(targetPath),
          pages: pdfData.pages,
          ingestedAt: new Date().toISOString(),
        },
      });
    }

    // Atomically replace old chunks with new ones
    console.log(`💾 Replacing old chunks in PostgreSQL table 'resume_chunks'...`);
    const count = await replaceResumeChunks(chunkInputs);

    const message = `Successfully parsed '${path.basename(targetPath)}' and updated ${count} chunk(s) in PostgreSQL pgvector.`;
    console.log(`✅ ${message}`);
    return { success: true, count, message };
  } catch (error: any) {
    const message = `PDF ingestion error: ${error.message}`;
    console.error(`❌ [Resume Ingest Error] ${message}`);
    return { success: false, count: 0, message };
  }
}

// Execute script directly if called from CLI
if (process.argv[1] && process.argv[1].endsWith('ingestResumePdf.ts')) {
  ingestResumePdf()
    .then(async (res) => {
      if (!res.success) process.exitCode = 1;
      await closePgPool();
    })
    .catch(async (err) => {
      console.error(err);
      process.exitCode = 1;
      await closePgPool();
    });
}
