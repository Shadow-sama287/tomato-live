import { Router } from 'express';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { createAuthMiddleware } from '../../middleware/auth';
import { AppError } from '../../middleware/errorHandler';
import { SupportAgent } from './agent';
import { SupportTools } from './tools';

const askSchema = z.object({
  order_id: z.string().min(1).optional(),
  question: z.string().min(1).max(600).optional(),
  message: z.string().min(1).max(600).optional(),
});

export function createSupportRouter(
  db: IDatabaseRepository,
  locationStore: ILocationStore,
  cfg: AppConfig
): Router {
  const router = Router();
  const { requireAuth } = createAuthMiddleware(cfg.jwtSecret);
  const tools = new SupportTools(db, locationStore, cfg.riderOfflineSeconds * 1000);
  const agent = new SupportAgent(tools, cfg);

  // M7: AI Support endpoint — grounded answers through tool calls, never inventing status
  router.post('/ask', requireAuth, async (req, res, next) => {
    try {
      const body = askSchema.parse(req.body ?? {});
      const question = body.question ?? body.message;
      if (!question) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Provide a question or message field');
      }

      // Extract order_id from body or fallback to UUID pattern inside question
      let orderId = body.order_id;
      if (!orderId) {
        const uuidMatch = question.match(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
        );
        if (uuidMatch) orderId = uuidMatch[0];
      }

      if (!orderId) {
        // Fallback to the caller's most recent order
        const recent = await db.listOrders(
          req.user!.role === 'customer'
            ? { customer_id: req.user!.sub, limit: 1 }
            : req.user!.role === 'restaurant'
              ? { restaurant_id: req.user!.sub, limit: 1 }
              : req.user!.role === 'rider'
                ? { rider_id: req.user!.sub, limit: 1 }
                : { limit: 1 }
        );
        orderId = recent[0]?.id;
      }

      if (!orderId) {
        throw new AppError(400, 'ORDER_ID_REQUIRED', 'Please provide an order_id to inspect');
      }

      const order = await db.getOrderById(orderId);
      if (
        order &&
        req.user!.role !== 'admin' &&
        order.customer_id !== req.user!.sub &&
        order.restaurant_id !== req.user!.sub &&
        order.rider_id !== req.user!.sub
      ) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }

      const response = await agent.ask(question, orderId);
      res.json(response);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
