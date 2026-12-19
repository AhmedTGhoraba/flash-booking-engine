import { Logger } from '@nestjs/common';

/**
 * Runs `tick` repeatedly with a pause between runs. `tick` returns true when
 * there may be more work (a full batch), in which case it runs again
 * immediately to drain backlogs instead of waiting out the interval.
 *
 * Uses chained setTimeout rather than setInterval so ticks never overlap.
 */
export class PollingLoop {
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly name: string,
    private readonly intervalMs: number,
    private readonly tick: () => Promise<boolean>,
    private readonly logger = new Logger(name),
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.current;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.current = this.run();
    }, delay);
  }

  private async run(): Promise<void> {
    let more = false;
    try {
      more = await this.tick();
    } catch (err) {
      this.logger.error(`${this.name} tick failed: ${(err as Error).message}`);
    }
    this.schedule(more ? 0 : this.intervalMs);
  }
}
