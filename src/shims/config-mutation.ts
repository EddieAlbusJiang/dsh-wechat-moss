/**
 * OpenClaw's config mutation facility has no equivalent here: the DSH plugin
 * owns its own account files. The upstream channel only uses this from its
 * host gateway reload helper, which the DSH bridge does not call.
 */
export async function mutateConfigFile(_params: unknown): Promise<void> {
  throw new Error("dsh-wechat-moss: OpenClaw config mutation is not available");
}
