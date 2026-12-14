import fs from 'fs';
import os from 'os';
import path from 'path';
import { PDFParse } from 'pdf-parse';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  chunkResumeText,
  ingestResumePdf,
  parseArgs,
} from '../src/scripts/ingestResumePdf.js';
import * as embeddingService from '../src/services/embeddingService.js';
import * as pgVectorService from '../src/services/pgVectorService.js';

describe('Resume PDF Ingestion Pipeline', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('should parse command-line arguments for custom file paths', () => {
    const args = parseArgs(['node', 'script.js', '--file', 'custom/my_resume.pdf']);
    expect(args.filePath).toContain('my_resume.pdf');
  });

  it('should default to data/resume.pdf when no arguments provided', () => {
    const args = parseArgs(['node', 'script.js']);
    expect(args.filePath).toContain('data');
    expect(args.filePath).toContain('resume.pdf');
  });

  it('should segment structured resume text by major section headers', () => {
    const sampleResume = `
Vyshnav P C
Full-Stack & AI Engineer

SUMMARY
Passionate engineer building agentic AI architectures and scalable backend workflows.

TECHNICAL SKILLS
Languages: TypeScript, JavaScript, Python
Frameworks: Node.js, Express, LangGraph, React

EXPERIENCE
Software Engineer at Neutrinos
Built enterprise AI applications and distributed workflows.

EDUCATION
Brototype Institute of Technology
    `.trim();

    const chunks = chunkResumeText(sampleResume);

    expect(chunks.length).toBeGreaterThanOrEqual(4);
    const titles = chunks.map((c) => c.title);
    expect(titles).toContain('SUMMARY');
    expect(titles).toContain('TECHNICAL SKILLS');
    expect(titles).toContain('EXPERIENCE');
    expect(titles).toContain('EDUCATION');

    const skillsChunk = chunks.find((c) => c.title === 'TECHNICAL SKILLS');
    expect(skillsChunk?.content).toContain('LangGraph');
  });

  it('splits large resume sections and long lines into compact chunks without losing section titles', () => {
    const bullets = Array.from(
      { length: 10 },
      (_, idx) =>
        `- Built scalable microservice module ${idx + 1} with TypeScript, PostgreSQL pgvector indexing, and Redis queues.`
    ).join('\n');
    const longSingleParagraph =
      'Designed distributed multi-agent backend pipelines using LangGraph, Express SSE streaming, BullMQ workers, and PostgreSQL vector search. '.repeat(
        6
      );

    const largeResume = `
EXPERIENCE
${bullets}

PROJECTS
${longSingleParagraph}
    `.trim();

    const chunks = chunkResumeText(largeResume);

    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.every((c) => c.content.length <= 500)).toBe(true);
    expect(chunks.some((c) => c.title === 'EXPERIENCE')).toBe(true);
    expect(chunks.some((c) => c.title === 'PROJECTS')).toBe(true);
    expect(() => chunkResumeText('short', 10)).toThrow('at least 50');
  });

  it('should return a friendly notice and exit safely when PDF is not yet present', async () => {
    const result = await ingestResumePdf('data/non_existent_resume_file.pdf');

    expect(result.success).toBe(false);
    expect(result.count).toBe(0);
    expect(result.message).toContain('No resume PDF found');
    expect(result.message).toContain('Please place your resume file');
  });

  it('stops cleanly before generating embeddings when initPgVectorTable returns false', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const tmpPdf = path.join(os.tmpdir(), `test-resume-${Date.now()}.pdf`);
    fs.writeFileSync(tmpPdf, '%PDF-1.4\n%%EOF');

    vi.spyOn(PDFParse.prototype, 'getText').mockResolvedValueOnce({
      text: 'TECHNICAL SKILLS\nTypeScript, LangGraph, PostgreSQL',
    } as any);
    vi.spyOn(PDFParse.prototype, 'getInfo').mockResolvedValueOnce({ numPages: 1 } as any);
    vi.spyOn(PDFParse.prototype, 'destroy').mockResolvedValueOnce(undefined as any);
    vi.spyOn(pgVectorService, 'initPgVectorTable').mockResolvedValueOnce(false);
    const embedSpy = vi.spyOn(embeddingService, 'generateTextEmbedding');

    try {
      const result = await ingestResumePdf(tmpPdf);
      expect(result.success).toBe(false);
      expect(result.count).toBe(0);
      expect(result.message).toContain('Could not initialize PostgreSQL');
      expect(embedSpy).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpPdf, { force: true });
    }
  });
});
