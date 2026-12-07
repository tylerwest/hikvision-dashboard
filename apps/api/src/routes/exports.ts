import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ExportQueue, ExportRequestError } from '../jobs/export-queue.js';

const createSchema = z.object({
  channel: z.coerce.number().int().min(1).max(64),
  start: z.string().min(1),
  end: z.string().min(1),
  format: z.literal('mp4').optional(),
  playbackUri: z.string().url().optional(),
});

const idSchema = z.object({
  id: z.string().uuid(),
});

export function registerExportRoutes(app: FastifyInstance, exports: ExportQueue): void {
  app.post('/api/exports', async (request, reply) => {
    const body = createSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid_request' });
    }

    try {
      const job = exports.create(body.data);
      return reply.code(202).send(job);
    } catch (error) {
      if (error instanceof ExportRequestError) {
        return reply
          .code(exportStatus(error.code))
          .send({ error: error.code, message: error.message });
      }
      request.log.error({ reason: 'unexpected export failure' }, 'export creation failed');
      return reply.code(500).send({ error: 'internal_error' });
    }
  });

  app.get('/api/exports', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return reply.send({ items: exports.list() });
  });

  app.get('/api/exports/:id', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(404).send({ error: 'not_found' });
    }
    try {
      reply.header('Cache-Control', 'private, no-store');
      return reply.send(exports.get(params.data.id));
    } catch (error) {
      if (error instanceof ExportRequestError) {
        return reply.code(404).send({ error: 'not_found' });
      }
      throw error;
    }
  });

  app.get('/api/exports/:id/download', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(404).send({ error: 'not_found' });
    }

    let file: ReturnType<ExportQueue['fileFor']>;
    try {
      file = exports.fileFor(params.data.id);
    } catch (error) {
      if (error instanceof ExportRequestError) {
        const status = error.code === 'not_ready' ? 409 : 404;
        return reply.code(status).send({ error: error.code });
      }
      throw error;
    }

    try {
      await stat(file.path);
    } catch {
      return reply.code(404).send({ error: 'export_file_missing' });
    }

    reply
      .type('video/mp4')
      .header('Content-Disposition', `attachment; filename="${file.filename}"`)
      .header('Cache-Control', 'private, no-store')
      .header('X-Content-Type-Options', 'nosniff');
    return reply.send(createReadStream(file.path));
  });
}

function exportStatus(code: ExportRequestError['code']): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'overlap':
    case 'not_ready':
      return 409;
    case 'too_long':
    case 'too_large':
      return 422;
    default:
      return 400;
  }
}
