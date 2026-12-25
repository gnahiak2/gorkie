export type WebhookHandler = (
  request: Request,
  waitUntil: (task: Promise<unknown>) => void
) => Promise<Response>;

export interface WebhookListener {
  isReady: () => boolean;
  markReady: () => void;
  pending: () => number;
  readonly port: number;
  stop: () => Promise<void>;
}
