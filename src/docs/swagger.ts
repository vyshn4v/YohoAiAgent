export const swaggerDocument = {
  openapi: '3.0.3',
  info: {
    title: 'Yoho - Portfolio AI Agent API',
    version: '1.0.0',
    description:
      'Backend API for Yoho, Vyshnav P C’s personal AI portfolio and scheduling agent built with LangGraph, Gemini, PostgreSQL pgvector, BullMQ, and Redis.\n\n' +
      '### Key Features:\n' +
      '- **Multi-Agent RAG**: 4-tier pipeline using Gemini Decision AI, small/big models, and PostgreSQL pgvector.\n' +
      '- **Lead Booking & Email Verification**: Captures meeting requests (`name`, `email`, `phone`, `reason`), verifies email via encrypted OTP in Redis & BullMQ, and guarantees response within 24 hours.\n' +
      '- **Interactive Generative UI (`uiAction`)**: Emits inline OTP and form action payloads for seamless in-chat widgets.\n' +
      '- **Knowledge Ingestion**: Indexes resume PDF chunks into PostgreSQL pgvector.',
    contact: {
      name: 'Vyshnav P C',
      email: 'vyshnav@example.com',
    },
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Local Development Server',
    },
  ],
  components: {
    securitySchemes: {
      AdminApiKey: {
        type: 'apiKey',
        in: 'header',
        name: 'x-api-key',
      },
    },
  },
  paths: {
    '/api/chat/stream': {
      post: {
        tags: ['Chat & Agent (SSE Streaming)'],
        summary: 'Stream AI agent response via Server-Sent Events (SSE)',
        description:
          'Server-Sent Events streaming endpoint. Emits real-time node progress (`event: status`) during execution, followed by reply `event: token` chunks only after the LangGraph event stream finishes (not while the LLM is generating), optional `event: ui_action`, and the final `event: done` payload. Supports cross-domain and cross-subdomain frontends.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['message'],
                properties: {
                  message: {
                    type: 'string',
                    description: 'The user message or query.',
                    example: 'Tell me about your experience with LangGraph and BullMQ',
                  },
                  conversationId: {
                    type: 'string',
                    description: 'Optional session ID.',
                    example: '550e8400-e29b-41d4-a716-446655440000',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Server-Sent Events stream',
            content: {
              'text/event-stream': {
                schema: {
                  type: 'string',
                  example:
                    'event: status\ndata: {"node":"decision_router","status":"understanding_query"}\n\n' +
                    'event: token\ndata: {"token":"Vyshnav","conversationId":"..."}\n\n' +
                    'event: ui_action\ndata: {"type":"otp_input","title":"Enter 6-Digit Verification Code","email":"user@example.com","length":6}\n\n' +
                    'event: done\ndata: {"reply":"...","intent":"schedule_enquiry","uiAction":{"type":"otp_input","email":"user@example.com","length":6}}\n\n',
                },
              },
            },
          },
        },
      },
      get: {
        tags: ['Chat & Agent (SSE Streaming)'],
        summary: 'Stream AI agent response via GET SSE (for native browser EventSource)',
        description:
          'Enables native browser `new EventSource("http://.../api/chat/stream?message=hello")` without requiring external libraries on the frontend.',
        parameters: [
          {
            name: 'message',
            in: 'query',
            required: true,
            schema: { type: 'string' },
            description: 'User message',
            example: 'What are your core skills?',
          },
          {
            name: 'conversationId',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Conversation session ID',
          },
        ],
        responses: {
          '200': {
            description: 'Server-Sent Events stream',
            content: {
              'text/event-stream': {},
            },
          },
        },
      },
    },
    '/api/chat': {
      post: {
        tags: ['Chat & Agent'],
        summary: 'Send a message to the AI agent',
        description:
          'Processes the conversation through the LangGraph multi-agent pipeline. Handles portfolio queries using RAG and manages the meeting enquiry + OTP verification flow.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['message'],
                properties: {
                  message: {
                    type: 'string',
                    description: 'The user message or query.',
                    example: 'What are your main technical skills and experience?',
                  },
                  conversationId: {
                    type: 'string',
                    description:
                      'Optional session ID to persist conversation history across turns.',
                    example: '550e8400-e29b-41d4-a716-446655440000',
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Successful agent response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    reply: {
                      type: 'string',
                      description: 'The generated response from the AI agent.',
                    },
                    conversationId: {
                      type: 'string',
                      description: 'The conversation session ID.',
                    },
                    intent: {
                      type: 'string',
                      enum: ['profile_query', 'greeting', 'schedule_enquiry', 'out_of_scope', 'direct'],
                      description: 'Classified user intent.',
                    },
                    retrievedCount: {
                      type: 'integer',
                      description: 'Number of relevant profile documents retrieved.',
                    },
                    uiAction: {
                      type: 'object',
                      nullable: true,
                      description:
                        'Interactive Generative UI metadata for frontends (e.g. inline OTP input box or form).',
                      properties: {
                        type: { type: 'string', example: 'otp_input' },
                        title: { type: 'string', example: 'Enter 6-Digit Verification Code' },
                        email: { type: 'string', example: 'client@example.com' },
                        length: { type: 'integer', example: 6 },
                        placeholder: { type: 'string', example: '123456' },
                      },
                    },
                  },
                  example: {
                    reply:
                      'A 6-digit verification code has been dispatched to client@example.com. Vyshnav will personally get in touch within 24 hours.',
                    conversationId: '550e8400-e29b-41d4-a716-446655440000',
                    intent: 'schedule_enquiry',
                    uiAction: {
                      type: 'otp_input',
                      title: 'Enter 6-Digit Verification Code',
                      email: 'client@example.com',
                      length: 6,
                      placeholder: '123456',
                    },
                    retrievedCount: 0,
                  },
                },
              },
            },
          },
          '400': {
            description: 'Invalid request body (missing message)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                  },
                },
              },
            },
          },
          '500': {
            description: 'Internal server or pipeline processing error',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                    details: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/health': {
      get: {
        tags: ['System Health'],
        summary: 'Check system health and service configuration',
        description:
          'Reports live Redis connectivity status (`redis`), along with configuration status (rather than live connectivity checks) for `pgvector`, OpenRouter, and LangSmith.',
        responses: {
          '200': {
            description: 'Health status response',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string', example: 'healthy' },
                    timestamp: { type: 'string', example: '2026-11-13T13:30:00.000Z' },
                    services: {
                      type: 'object',
                      properties: {
                        redis: { type: 'string', example: 'connected' },
                        pgvector: {
                          type: 'object',
                          properties: {
                            configured: { type: 'boolean', example: true },
                            dimension: { type: 'integer', example: 768 },
                          },
                        },
                        openrouter: {
                          type: 'object',
                          properties: {
                            configured: { type: 'boolean', example: true },
                            model: { type: 'string', example: 'openai/gpt-4o-mini' },
                          },
                        },
                        langsmith: {
                          type: 'object',
                          properties: {
                            configured: { type: 'boolean', example: true },
                            project: { type: 'string', example: 'ai-portfolio-agent' },
                          },
                        },
                      },
                    },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/ingest': {
      post: {
        tags: ['Knowledge Base'],
        security: [{ AdminApiKey: [] }],
        summary: 'Index resume PDF into PostgreSQL pgvector',
        description:
          'Reads the resume PDF, chunks the text into semantic sections, generates vector embeddings, and atomically replaces rows in the `resume_chunks` pgvector table.',
        responses: {
          '200': {
            description: 'Ingestion results',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', example: true },
                    count: { type: 'integer', example: 5 },
                    message: { type: 'string', example: 'Successfully parsed resume.pdf and updated 5 chunk(s) in PostgreSQL pgvector.' },
                  },
                },
              },
            },
          },
          '500': {
            description: 'Ingestion error',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/enquiries': {
      get: {
        tags: ['Enquiries & Leads'],
        security: [{ AdminApiKey: [] }],
        summary: 'List verified scheduled meeting enquiries',
        description:
          'Fetches a paginated slice of confirmed consultation leads stored permanently in PostgreSQL (`enquiries` table) that have passed OTP email verification. Use the `page` (1-based, default `1`) and `limit` (1-100, default `50`) query parameters, and request subsequent pages when `hasMore` is `true` by passing `page=nextPage` (for example, `GET /api/enquiries?page=2&limit=50`).',
        parameters: [
          {
            name: 'page',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, default: 1 },
            description: '1-based page number to retrieve.',
            example: 1,
          },
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            description: 'Maximum number of enquiries to fetch per page (1 to 100).',
            example: 50,
          },
        ],
        responses: {
          '200': {
            description: 'Paginated list of verified enquiries',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    count: { type: 'integer', example: 1 },
                    page: { type: 'integer', example: 1 },
                    limit: { type: 'integer', example: 50 },
                    total: { type: 'integer', example: 1 },
                    totalPages: { type: 'integer', example: 1 },
                    hasMore: { type: 'boolean', example: false },
                    nextPage: { type: 'integer', nullable: true, example: null },
                    enquiries: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          id: { type: 'string', example: 'e45b8504-20b8-4c9f-8640-f1dcb14b0b8c' },
                          name: { type: 'string', example: 'Sarah Connor' },
                          email: { type: 'string', example: 'sarah@example.com' },
                          phone: { type: 'string', example: '+1 555-0199' },
                          reason: { type: 'string', example: 'Discuss multi-agent architecture and contract engagement.' },
                          createdAt: { type: 'string', example: '2026-11-13T13:00:00.000Z' },
                          status: { type: 'string', example: 'confirmed' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': {
            description: 'Invalid pagination query parameter',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                  },
                },
              },
            },
          },
          '500': {
            description: 'Error retrieving enquiries',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    error: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};
