type TypingConfig = {
  start?: () => unknown;
  stop?: () => unknown;
};

/**
 * Minimal structural replacement for OpenClaw's typing helper. The DSH
 * dispatcher ignores typing callbacks, but the upstream message path still
 * constructs them before delegating.
 */
export function createTypingCallbacks(config: TypingConfig): {
  start(): Promise<void>;
  stop(): Promise<void>;
} {
  let active = false;
  return {
    async start() {
      if (active) return;
      active = true;
      await config.start?.();
    },
    async stop() {
      if (!active) return;
      active = false;
      await config.stop?.();
    },
  };
}
