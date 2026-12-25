export type WebhookHandler = (
  request: Request,
  waitUntil: (task: Promise<unknown>) => void
) => Promise<Response>;

export interface WebhookListener {
  markReady: () => void;
  pending: () => number;
  readonly port: number;
  stop: () => Promise<void>;
}
