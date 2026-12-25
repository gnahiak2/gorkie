import type { WorkerStopOptions } from '@mastra/core/worker';
import { MastraWorker } from '@mastra/core/worker';
import type { WebhookListener } from '../types/webhook';

export class WebhookWorker extends MastraWorker {
  readonly name = 'webhook';
  readonly #listener: WebhookListener;
  #running = true;

  constructor({ listener }: { listener: WebhookListener }) {
    super();
    this.#listener = listener;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  start(): Promise<void> {
    this.#running = true;
    return Promise.resolve();
  }

  async stop(_options?: WorkerStopOptions): Promise<void> {
    this.#running = false;
    await this.#listener.stop();
  }
}
