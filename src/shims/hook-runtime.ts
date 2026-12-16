/**
 * DSH does not run OpenClaw plugin hooks. The upstream channel checks the
 * global hook runner first, so these helpers are only structural fallbacks.
 */
export function fireAndForgetHook(promise: Promise<unknown>, _message: string): void {
  void promise.catch(() => {});
}

export function buildCanonicalSentMessageHookContext<T>(params: T): T {
  return params;
}

export function toPluginMessageContext<T>(context: T): T {
  return context;
}

export function toPluginMessageSentEvent<T>(context: T): T {
  return context;
}
