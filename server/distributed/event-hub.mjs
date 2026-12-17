import { randomUUID } from "node:crypto";

export class WorkflowEventHub {
  /**
   * @param {{
   *   store: any;
   *   metrics?: any;
   *   pollIntervalMs?: number;
   *   batchSize?: number;
   *   logger?: Pick<Console, "error">;
   * }} options
   */
  constructor({
    store,
    metrics = null,
    pollIntervalMs = 150,
    batchSize = 500,
    logger = console,
  }) {
    if (!store) throw new Error("The event hub requires a workflow store.");
    this.store = store;
    this.metrics = metrics;
    this.pollIntervalMs = clampInteger(pollIntervalMs, 25, 5_000, 150);
    this.batchSize = clampInteger(batchSize, 1, 2_000, 500);
    this.logger = logger;
    this.subscribers = new Map();
    this.timer = null;
    this.polling = false;
    this.stopped = true;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.poll();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const subscribers of this.subscribers.values()) {
      for (const subscriber of subscribers.values()) {
        subscriber.close?.();
      }
    }
    this.subscribers.clear();
    while (this.polling) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  subscribe({
    workspaceId,
    workflowId,
    after = 0,
    onEvent,
    onError = () => {},
    onClose = () => {},
  }) {
    const id = randomUUID();
    const key = subscriberKey(workspaceId, workflowId);
    const group = this.subscribers.get(key) || new Map();
    const subscriber = {
      id,
      workspaceId,
      workflowId,
      after: clampInteger(after, 0, Number.MAX_SAFE_INTEGER, 0),
      onEvent,
      onError,
      onClose,
      closed: false,
      close: () => {
        if (subscriber.closed) return;
        subscriber.closed = true;
        group.delete(id);
        if (!group.size) this.subscribers.delete(key);
        onClose();
      },
    };
    group.set(id, subscriber);
    this.subscribers.set(key, group);
    this.recordGauge();
    void this.poll();
    return () => subscriber.close();
  }

  async poll() {
    if (this.stopped || this.polling || !this.subscribers.size) return;
    this.polling = true;
    const startedAt = performance.now();
    try {
      const groups = [...this.subscribers.values()].filter(
        (group) => group.size > 0,
      );
      await Promise.all(
        groups.map(async (group) => {
          const first = group.values().next().value;
          if (!first || first.closed) return;
          const cursor = Math.min(
            ...[...group.values()].map((subscriber) => subscriber.after),
          );
          let events;
          try {
            events = await this.store.listEventsAfter(
              first.workspaceId,
              first.workflowId,
              cursor,
              this.batchSize,
            );
          } catch (error) {
            this.metrics?.increment("tandem_event_hub_poll_errors_total");
            for (const subscriber of [...group.values()]) {
              subscriber.onError(error);
              subscriber.close();
            }
            return;
          }
          for (const event of events) {
            for (const subscriber of [...group.values()]) {
              if (subscriber.closed || event.sequence <= subscriber.after) {
                continue;
              }
              try {
                const accepted = await subscriber.onEvent(event);
                if (accepted === false) {
                  this.metrics?.increment("tandem_event_hub_slow_clients_total");
                  subscriber.close();
                  continue;
                }
                subscriber.after = event.sequence;
              } catch (error) {
                subscriber.onError(error);
                subscriber.close();
              }
            }
          }
          this.metrics?.increment(
            "tandem_event_hub_events_delivered_total",
            {},
            events.length,
          );
        }),
      );
      this.metrics?.observe(
        "tandem_event_hub_poll_duration_ms",
        {},
        performance.now() - startedAt,
      );
    } catch (error) {
      this.metrics?.increment("tandem_event_hub_poll_failures_total");
      this.logger.error?.("Event hub poll failed", error);
    } finally {
      this.polling = false;
      this.recordGauge();
    }
  }

  recordGauge() {
    this.metrics?.setGauge(
      "tandem_event_hub_subscribers",
      {},
      [...this.subscribers.values()].reduce(
        (total, group) => total + group.size,
        0,
      ),
    );
  }
}

function subscriberKey(workspaceId, workflowId) {
  return `${workspaceId}\0${workflowId}`;
}

function clampInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}
