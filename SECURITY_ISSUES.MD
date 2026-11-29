# Security Vulnerability Audit

Documented in accordance with [SECURITY_INSTRUCTION.md](/docs/SECURITY_INSTRUCTION.md) (Rules 2 & 3).

## Detected Dependencies with Known Vulnerabilities

The following packages contain upstream security advisories reported by `npm audit` (13 total: 2 critical, 7 high, 4 moderate — major-version upgrades deferred pending user approval):

1. **`tinypool` (<=2.1.1)** - Critical (dev-only via `vitest`)
   - **Advisory:** Prototype pollution gadget leading to potential RCE (GHSA-5gmw-xhrv-c9v3 / GHSA-85c8-ppgw-ccpr).
   - **Source:** Pulled transitively via `vitest@3.0.7`.
   - **Recommended Action:** Upgrade `vitest` to v5+ when approved.

2. **`@vitest/mocker` (<=4.1.11)** - Moderate (dev-only via `vitest`)
   - **Advisory:** Path traversal / arbitrary file read and unauthenticated manual mock registration code injection (GHSA-82fw-gwwq-j7x9 / GHSA-qxg6-89mg-rqv8).
   - **Source:** Pulled transitively via `vitest@3.0.7`.
   - **Recommended Action:** Upgrade `vitest` to v5+ when approved.

3. **`nodemailer` (<=10.1.3)** - High
   - **Advisory:** Addressparser ReDoS/mis-parsing, SMTP command injection via CRLF, `jsonTransport` / raw option file & URL access bypasses, TLS SNI cache issue (GHSA-mm7p-fcc7-pg87 / GHSA-c7w3-x93f-qmm8 and related advisories).
   - **Source:** Direct dependency `nodemailer@6.10.0`.
   - **Recommended Action:** Upgrade to `nodemailer@10.6.1`+ when major upgrade is approved.

4. **`langsmith` (<=0.5.26)** - High
   - **Advisory:** Header injection SSRF and prototype pollution (GHSA-v34v-rq6j-cj6p / GHSA-fw9q-39r9-c252).
   - **Source:** Transitive dependency via `@langchain/core`.
   - **Recommended Action:** Upgrade `@langchain/core` / `@langchain/langgraph` / `@langchain/openai` when major release upgrade is approved.

5. **`zod` (<4.6.6)** - High
   - **Advisory:** Memory exhaustion on oversized constrained collections (GHSA-mrhx-c7xc-m3w5).
   - **Source:** Direct dependency `zod@^3.24.2` and transitive dependency of `@langchain/core` and `openai`.
   - **Recommended Action:** Upgrade to `zod@4.6.6`+ alongside `openai` / `@langchain/*` major upgrades when approved.

6. **`uuid` (<11.1.1)** - Moderate
   - **Advisory:** Missing buffer bounds check in v3/v5/v6 when buffer is provided (GHSA-w5hq-g745-h8pq).
   - **Source:** Transitive dependency via `@langchain/core` / `@langchain/langgraph*` / `langsmith`.
