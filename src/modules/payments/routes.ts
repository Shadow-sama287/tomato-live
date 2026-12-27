import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { RealtimeBroker } from '../../infra/realtime/broker';
import { createAuthMiddleware } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { PaymentStatus } from '../../types/domain';
import { signWebhookPayload, verifyWebhookSignature } from './signature';

const webhookBodySchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().optional(),
  }),
});

const simulateSchema = z.object({
  order_id: z.string().min(1),
  event_id: z.string().optional(),
  type: z.enum(['payment.succeeded', 'payment.failed']).default('payment.succeeded'),
  forged: z.boolean().default(false),
});

export function createPaymentsRouter(
  db: IDatabaseRepository,
  broker: RealtimeBroker,
  cfg: AppConfig
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(cfg.jwtSecret);

  // M6: Signed payment webhook — exact contract from spec
  router.post('/webhook', async (req, res, next) => {
    try {
      const sigHeader = req.header('X-Signature');
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

      const verify = verifyWebhookSignature(
        sigHeader,
        rawBody,
        cfg.webhookSecret,
        cfg.webhookToleranceSeconds
      );

      if (!verify.valid) {
        broker.publishOps({
          type: 'ops_activity',
          level: 'error',
          category: 'payment',
          message: `Rejected webhook signature: ${verify.reason}`,
          timestamp: Date.now(),
        });
        throw new AppError(401, 'INVALID_SIGNATURE', verify.reason ?? 'Invalid webhook signature');
      }

      const payload = webhookBodySchema.parse(req.body);
      const paymentStatus: PaymentStatus =
        payload.type === 'payment.succeeded'
          ? 'PAID'
          : payload.type === 'payment.failed'
            ? 'FAILED'
            : 'PENDING';

      const payloadHash = crypto.createHash('sha256').update(rawBody).digest('hex');
      const now = Date.now();

      const result = await db.recordPaymentWebhook({
        event_id: payload.id,
        order_id: payload.data.order_id,
        event_type: payload.type,
        payment_status: paymentStatus,
        payload_hash: payloadHash,
        now,
      });

      if (result.duplicate) {
        res.status(200).json({
          received: true,
          duplicate: true,
          event_id: payload.id,
          order_id: payload.data.order_id,
          payment_status: result.order?.payment_status ?? null,
        });
        return;
      }

      if (result.order) {
        broker.publishOrder(result.order.id, {
          type: 'status',
          order_id: result.order.id,
          status: result.order.status,
          previous_status: result.order.status,
          rider_id: result.order.rider_id,
          eta_seconds: result.order.eta_seconds,
          note: `Payment ${result.order.payment_status} via webhook ${payload.id}`,
          timestamp: now,
        });

        broker.publishOps({
          type: 'ops_activity',
          level: paymentStatus === 'PAID' ? 'success' : 'warn',
          category: 'payment',
          message: `Payment ${paymentStatus} for order ${result.order.id.slice(0, 8)} (event ${payload.id.slice(0, 12)})`,
          order_id: result.order.id,
          timestamp: now,
        });
      }

      res.status(200).json({
        received: true,
        duplicate: false,
        event_id: payload.id,
        order_id: payload.data.order_id,
        order_found: result.order_found,
        payment_status: result.order?.payment_status ?? null,
      });
    } catch (err) {
      next(err);
    }
  });

  // UI/demo helper: dispatches a signed (or intentionally forged) payment webhook internally
  router.post('/simulate', requireAuth, async (req, res, next) => {
    try {
      const body = simulateSchema.parse(req.body ?? {});
      const order = await db.getOrderById(body.order_id);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${body.order_id}' not found`);
      }

      const eventId = body.event_id ?? `evt_${crypto.randomBytes(6).toString('hex')}`;
      const payload = {
        id: eventId,
        type: body.type,
        data: {
          order_id: order.id,
          amount: order.total,
        },
      };
      const rawBody = JSON.stringify(payload);
      const signature = body.forged
        ? signWebhookPayload('wrong_forged_secret', rawBody)
        : signWebhookPayload(cfg.webhookSecret, rawBody);

      const verify = verifyWebhookSignature(
        signature,
        rawBody,
        cfg.webhookSecret,
        cfg.webhookToleranceSeconds
      );

      if (!verify.valid) {
        broker.publishOps({
          type: 'ops_activity',
          level: 'error',
          category: 'payment',
          message: `Blocked simulated forged webhook for order ${order.id.slice(0, 8)}`,
          order_id: order.id,
          timestamp: Date.now(),
        });
        throw new AppError(401, 'INVALID_SIGNATURE', verify.reason ?? 'Invalid webhook signature');
      }

      const paymentStatus: PaymentStatus = body.type === 'payment.succeeded' ? 'PAID' : 'FAILED';
      const result = await db.recordPaymentWebhook({
        event_id: eventId,
        order_id: order.id,
        event_type: body.type,
        payment_status: paymentStatus,
        payload_hash: crypto.createHash('sha256').update(rawBody).digest('hex'),
        now: Date.now(),
      });

      if (!result.duplicate && result.order) {
        broker.publishOrder(result.order.id, {
          type: 'status',
          order_id: result.order.id,
          status: result.order.status,
          previous_status: result.order.status,
          rider_id: result.order.rider_id,
          eta_seconds: result.order.eta_seconds,
          note: `Simulated payment ${result.order.payment_status} (${eventId})`,
          timestamp: Date.now(),
        });
        broker.publishOps({
          type: 'ops_activity',
          level: paymentStatus === 'PAID' ? 'success' : 'warn',
          category: 'payment',
          message: `Payment ${paymentStatus} for order ${order.id.slice(0, 8)} (${eventId})`,
          order_id: order.id,
          timestamp: Date.now(),
        });
      }

      res.json({
        received: true,
        duplicate: result.duplicate,
        event_id: eventId,
        payment_status: result.order?.payment_status ?? null,
        signature_header: signature,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
