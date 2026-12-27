import { DispatchJob, DispatchJobHandler, IDispatchQueue } from './types';

/**
 * Strictly asynchronous in-process dispatch queue.
 * Jobs are NEVER executed inline inside the HTTP request stack:
 * every enqueue schedules execution on the next timer tick via setImmediate/setTimeout.
 */
export class MemoryDispatchQueue implements IDispatchQueue {
  public readonly driver = 'memory-queue' as const;
  private handler: DispatchJobHandler | null = null;
  private pending: DispatchJob[] = [];
  private timers = new Set<NodeJS.Timeout>();
  private pumping = false;
  private running = false;

  async start(handler: DispatchJobHandler): Promise<void> {
    this.handler = handler;
    this.running = true;
    this.schedulePump();
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pending = [];
  }

  async enqueue(job: DispatchJob, delayMs = 0): Promise<void> {
    if (!this.running) {
      // Queue already stopped during shutdown
      return;
    }
    if (delayMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        if (!this.running) return;
        this.pending.push(job);
        this.schedulePump();
      }, delayMs);
      timer.unref?.();
      this.timers.add(timer);
      return;
    }

    this.pending.push(job);
    this.schedulePump();
  }

  async size(): Promise<number> {
    return this.pending.length + this.timers.size;
  }

  private schedulePump(): void {
    if (this.pumping || !this.running || !this.handler) return;
    this.pumping = true;
    setImmediate(() => {
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    try {
      while (this.running && this.handler && this.pending.length > 0) {
        const job = this.pending.shift()!;
        try {
          await this.handler(job);
        } catch (err) {
          if (process.env.NODE_ENV !== 'test') {
            console.error('[dispatch-queue] Job failed:', job.type, err);
          }
        }
      }
    } finally {
      this.pumping = false;
      if (this.running && this.pending.length > 0) {
        this.schedulePump();
      }
    }
  }
}
