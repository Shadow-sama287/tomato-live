export type DispatchJob =
  | {
      type: 'DISPATCH_ORDER';
      order_id: string;
      attempt?: number;
      excluded_rider_ids?: string[];
      reason?: string;
      enqueued_at: number;
    }
  | {
      type: 'CHECK_OFFER_TIMEOUT';
      offer_id: string;
      order_id: string;
      enqueued_at: number;
    };

export type DispatchJobHandler = (job: DispatchJob) => Promise<void>;

export interface IDispatchQueue {
  readonly driver: 'memory-queue' | 'redis-queue';
  start(handler: DispatchJobHandler): Promise<void>;
  stop(): Promise<void>;
  enqueue(job: DispatchJob, delayMs?: number): Promise<void>;
  size(): Promise<number>;
}
