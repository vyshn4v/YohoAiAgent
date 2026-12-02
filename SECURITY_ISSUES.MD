# Security Vulnerability Audit

Documented in accordance with [SECURITY_INSTRUCTION.md](/docs/SECURITY_INSTRUCTION.md) (Rules 2 & 3).

## Status: Resolved (`npm audit`: 0 vulnerabilities)

All previously reported dependency advisories were resolved by upgrading:
- `@langchain/core` -> `^1.5.1`
- `@langchain/langgraph` -> `^1.7.5`
- `@langchain/openai` -> `^1.8.5`
- `openai` -> `^7.65.0`
- `nodemailer` -> `^10.6.1` (with `@types/nodemailer@^8.0.2`)
- `zod` -> `^4.6.7`
- `uuid` -> `^14.0.3`
- `vitest` -> `^5.1.2`

Application-level hardening applied alongside this upgrade includes rate limiting on chat & OTP dispatch, `conversationId` validation, CR/LF email header sanitization, BullMQ-safe custom job IDs with durable 30-day deduplication receipts, and atomic grant-bound OTP/booking Redis Lua scripts.
