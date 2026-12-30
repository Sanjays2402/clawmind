import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { ask, askStream, cacheKey } from '@clawmind/rag';
import { QuerySchema } from '@clawmind/types';
import { nanoid } from 'nanoid';
import { recordHistory } from '../services/history.js';
import { emit as emitWebhook } from '../services/webhooks.js';
import { recordUsage } from '../services/usage.js';
import { enforceQuotaGate } from '../lib/quota-gate.js';
import { Scopes } from '../scopes.js';
import { completeStep as completeOnboardingStep } from '../services/onboarding.js';
import { applyRateLimitHeaders } from '../services/rate-headers.js';
import { enforceQueryBlocklist } from '../lib/query-blocklist-gate.js';
import { enforcePiiRedaction } from '../lib/pii-redaction-gate.js';
import { enforceModelAllowlist } from '../lib/model-allowlist-gate.js';
import {
  scanSources as scanInjectionSources,
} from '../lib/prompt-injection-gate.js';

export const askRoutes: FastifyPluginAsyncZod = async (app) => {
  app.post('/ask', {
    schema: { body: QuerySchema },
    preHandler: [app.requireAuth, app.requireScope(Scopes.Ask)],
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    handler: async (req, reply) => {
      const pii = await enforcePiiRedaction(app, reply, req.user!.id, '/v1/ask', req.body.q);
      if (!pii.ok) return;
      req.body.q = pii.query!;
      if (!(await enforceQueryBlocklist(app, reply, req.user!.id, '/v1/ask', req.body.q))) return;
      const gate = await enforceQuotaGate(app, reply, req.user!.id, 1);
      if (!gate.ok) return;
      const body = { ...req.body, q: app.aliases.expandQuery(req.body.q) };
      const key = cacheKey(body, app.clawmind.llm.id, app.corpusVersion.value);
      const cached = app.answerCache.get(key);
      if (cached) {
        reply.header('x-clawmind-cache', 'hit');
        return { id: nanoid(10), ...cached, cached: true };
      }
      reply.header('x-clawmind-cache', 'miss');
      const result = await ask(app.rag, body);
      if (!(await enforceModelAllowlist(app, reply, req.user!.id, '/v1/ask', result.model))) return;
      // Scan retrieved context for indirect prompt-injection. In
      // `block` mode we refuse to surface the answer at all even
      // though the LLM has already produced it; this is the
      // documented trade-off for a non-streaming endpoint and is
      // why the streaming path scans BEFORE the LLM is invoked.
      const scan = await scanInjectionSources(app, req.user!.id, '/v1/ask', result.sources);
      if (scan.mode === 'block' && scan.flagged.length > 0) {
        return reply.code(422).send({
          error: 'injection-detected',
          message:
            'Retrieved context contains content matching the workspace prompt-injection policy. The response was withheld.',
          sourceIds: scan.flagged.map((f) => f.source.id),
        });
      }
      const annotatedResult = { ...result, sources: scan.annotated };
      app.answerCache.set(key, annotatedResult);
      const id = nanoid(10);
      await recordHistory(app.clawmind.dataDir, {
        id, ts: Date.now(), userId: req.user!.id, query: req.body.q,
        answer: result.text, sources: result.sources, model: result.model,
      });
      // Fire webhooks out-of-band so a slow receiver never delays the
      // user-facing response. Errors are isolated inside emit().
      void emitWebhook(app.clawmind.dataDir, 'ask.completed', {
        id, query: req.body.q, answer: result.text, sources: result.sources, model: result.model,
      }, req.user!.id);
      void recordUsage(app.clawmind.dataDir, req.user!.id, 'ask', 1).catch(() => undefined);
      void completeOnboardingStep(app.clawmind.dataDir, req.user!.id, 'ask').catch(() => undefined);
      return { id, ...annotatedResult };
    },
  });

  app.get('/ask/cache/stats', {
    preHandler: [app.requireAuth, app.requireScope(Scopes.Ask)],
    handler: async () => ({ ...app.answerCache.stats(), corpusVersion: app.corpusVersion.value }),
  });

  app.post('/ask/cache/clear', {
    preHandler: [app.requireRole('owner'), app.requireScope(Scopes.Maintenance)],
    handler: async () => {
      app.answerCache.clear();
      return { ok: true };
    },
  });

  app.post('/ask/stream', {
    schema: { body: QuerySchema },
    preHandler: [app.requireAuth, app.requireScope(Scopes.Ask)],
    handler: async (req, reply) => {
      const pii = await enforcePiiRedaction(app, reply, req.user!.id, '/v1/ask/stream', req.body.q);
      if (!pii.ok) return;
      req.body.q = pii.query!;
      if (!(await enforceQueryBlocklist(app, reply, req.user!.id, '/v1/ask/stream', req.body.q))) return;
      // Enforce model allowlist before opening the SSE stream so a denied
      // model never produces partial tokens to the client.
      if (!(await enforceModelAllowlist(app, reply, req.user!.id, '/v1/ask/stream', app.clawmind.llm.id))) return;
      reply.raw.setHeader('content-type', 'text/event-stream');
      reply.raw.setHeader('cache-control', 'no-cache');
      reply.raw.setHeader('connection', 'keep-alive');
      reply.hijack();
      const send = (event: unknown) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      try {
        let buf = '';
        const sources: any[] = [];
        const body = { ...req.body, q: app.aliases.expandQuery(req.body.q) };
        let injectionBlocked = false;
        let injectionFlagsBySource: Record<string, unknown> | null = null;
        for await (const evt of askStream(app.rag, body)) {
          if (evt.type === 'sources') {
            const incoming = evt.value as any[];
            sources.push(...incoming);
            const scan = await scanInjectionSources(
              app,
              req.user!.id,
              '/v1/ask/stream',
              incoming,
            );
            if (scan.mode === 'block' && scan.flagged.length > 0) {
              injectionBlocked = true;
              send({
                type: 'error',
                value: {
                  code: 'injection-detected',
                  message:
                    'Retrieved context matched the workspace prompt-injection policy; response withheld.',
                  sourceIds: scan.flagged.map((f) => f.source.id),
                },
              });
              break;
            }
            const annotated = scan.annotated;
            if (scan.flagged.length > 0 && scan.mode === 'flag') {
              injectionFlagsBySource = Object.fromEntries(
                scan.flagged.map((f) => [f.source.id, f.flags]),
              );
              send({
                type: 'injection-flags',
                value: { mode: scan.mode, flags: injectionFlagsBySource },
              });
            }
            send({ type: 'sources', value: annotated });
            continue;
          }
          if (evt.type === 'token') buf += evt.value;
          send(evt);
          if (evt.type === 'error') return;
        }
        if (!injectionBlocked) {
          await recordHistory(app.clawmind.dataDir, {
            id: nanoid(10), ts: Date.now(), userId: req.user!.id,
            query: req.body.q, answer: buf, sources: sources as never, model: app.clawmind.llm.id,
          });
          void emitWebhook(app.clawmind.dataDir, 'ask.completed', {
            query: req.body.q, answer: buf, sources, model: app.clawmind.llm.id,
          }, req.user!.id);
        }
      } catch (err) {
        send({ type: 'error', value: { message: (err as Error).message } });
      } finally {
        reply.raw.end();
      }
    },
  });
};
