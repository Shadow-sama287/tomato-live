import { OrderStatus, Role } from '../../types/domain';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface TransitionCheck {
  allowed: boolean;
  code?: 'INVALID_TRANSITION' | 'PAYMENT_REQUIRED' | 'FORBIDDEN_ROLE';
  message?: string;
}

export function canTransition(
  from: OrderStatus,
  to: OrderStatus,
  actorRole: Role,
  paymentStatus: 'PENDING' | 'PAID' | 'FAILED'
): TransitionCheck {
  if (from === to) {
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      message: `Order is already in status ${from}`,
    };
  }

  const nextAllowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!nextAllowed.includes(to)) {
    return {
      allowed: false,
      code: 'INVALID_TRANSITION',
      message: `Illegal order status transition: ${from} -> ${to}. Allowed from ${from}: [${nextAllowed.join(', ') || 'none'}]`,
    };
  }

  // M6: Payment gate — orders can only be ACCEPTED after payment succeeds
  if (to === 'ACCEPTED' && paymentStatus !== 'PAID') {
    return {
      allowed: false,
      code: 'PAYMENT_REQUIRED',
      message: `Order cannot move to ACCEPTED before payment succeeds (current payment_status: ${paymentStatus})`,
    };
  }

  // Role permissions per transition
  if (actorRole === 'admin') {
    return { allowed: true };
  }

  if (to === 'ACCEPTED' || to === 'READY') {
    if (actorRole !== 'restaurant') {
      return {
        allowed: false,
        code: 'FORBIDDEN_ROLE',
        message: `Only 'restaurant' or 'admin' can transition an order to ${to}`,
      };
    }
  } else if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (actorRole !== 'rider' && actorRole !== 'restaurant') {
      return {
        allowed: false,
        code: 'FORBIDDEN_ROLE',
        message: `Only 'rider', 'restaurant', or 'admin' can transition an order to ${to}`,
      };
    }
  } else if (to === 'CANCELLED') {
    if (actorRole === 'rider') {
      return {
        allowed: false,
        code: 'FORBIDDEN_ROLE',
        message: `Riders cannot cancel orders directly; reject the dispatch offer instead`,
      };
    }
  }

  return { allowed: true };
}
