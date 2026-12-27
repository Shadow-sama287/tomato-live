import http from 'node:http';
import { URL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { IDatabaseRepository } from '../db';
import { ILocationStore } from '../location';
import { verifyToken } from '../../middleware/auth';
import { RealtimeBroker, RealtimeEvent } from './broker';

export interface WsServerDeps {
  broker: RealtimeBroker;
  db: IDatabaseRepository;
  locationStore: ILocationStore;
  jwtSecret: string;
}

export function attachWebSocketServer(server: http.Server, deps: WsServerDeps): WebSocketServer {
  const wss = new WebSocketServer({ server });

  wss.on('connection', async (ws: WebSocket, req: http.IncomingMessage) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = parsedUrl.pathname;
    const token = parsedUrl.searchParams.get('token');

    const safeSend = (payload: RealtimeEvent | { type: string; error?: string; timestamp?: number }) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    const orderMatch = pathname.match(/^\/ws\/orders\/([^/]+)\/track$/);
    const isOps = pathname === '/ws/ops';

    if (!orderMatch && !isOps) {
      safeSend({ type: 'error', error: 'Unknown WebSocket channel' });
      ws.close(1008, 'Unknown channel');
      return;
    }

    if (token) {
      try {
        const auth = verifyToken(token, deps.jwtSecret);
        if (orderMatch) {
          const order = await deps.db.getOrderById(orderMatch[1]);
          if (
            order &&
            auth.role !== 'admin' &&
            order.customer_id !== auth.sub &&
            order.restaurant_id !== auth.sub &&
            order.rider_id !== auth.sub
          ) {
            safeSend({ type: 'error', error: 'Forbidden' });
            ws.close(1008, 'Forbidden');
            return;
          }
        }
      } catch {
        safeSend({ type: 'error', error: 'Invalid token' });
        ws.close(1008, 'Invalid token');
        return;
      }
    }

    let unsubscribe: () => void;

    if (orderMatch) {
      const orderId = orderMatch[1];
      const order = await deps.db.getOrderById(orderId);
      if (!order) {
        safeSend({ type: 'error', error: 'Order not found' });
        ws.close(1008, 'Order not found');
        return;
      }
      const riderLoc = order.rider_id
        ? await deps.locationStore.getLocation(order.rider_id)
        : null;
      safeSend({
        type: 'snapshot',
        order_id: order.id,
        status: order.status,
        rider_id: order.rider_id,
        rider_location: riderLoc,
        eta_seconds: order.eta_seconds,
        surge_multiplier: order.surge_multiplier,
        batched: Boolean(order.batched),
        timestamp: Date.now(),
      });
      unsubscribe = deps.broker.subscribeOrder(orderId, (event) => safeSend(event));
    } else {
      unsubscribe = deps.broker.subscribeOps((event) => safeSend(event));
    }

    const pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        safeSend({ type: 'heartbeat', timestamp: Date.now() });
      }
    }, 15000);
    pingInterval.unref?.();

    ws.on('close', () => {
      clearInterval(pingInterval);
      unsubscribe();
    });

    ws.on('error', () => {
      clearInterval(pingInterval);
      unsubscribe();
    });
  });

  return wss;
}
