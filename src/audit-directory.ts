import fs from "node:fs/promises";
import path from "node:path";

export interface AuditDestination {
  /** Canonical audit root. */
  root: string;
  /** Canonical directory receiving exported dialog history. */
  dialogHistory: string;
  /** Whether the audit root or dialog history is reachable inside the bot workspace. */
  insideWorkspace: boolean;
}

export interface AuditIsolationPolicy {
  permissionPreset: string;
  approvalPolicy: string;
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolve and materialize the audit root and its dialogHistory directory.
 * Relative audit paths resolve against the bot working directory. Returns
 * canonical paths so membership checks are not fooled by trailing separators,
 * `..`, or links.
 */
export async function prepareAuditDestination(
  auditDirectory: string,
  workspaceDirectory: string,
): Promise<AuditDestination> {
  const configured = auditDirectory.trim();
  if (!configured) throw new Error("auditDirectory is empty");
  const workspace = path.resolve(workspaceDirectory);
  const lexicalRoot = path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(workspace, configured);
  await fs.mkdir(lexicalRoot, { recursive: true });
  const lexicalHistory = path.join(lexicalRoot, "dialogHistory");
  await fs.mkdir(lexicalHistory, { recursive: true });

  const workspaceReal = await fs.realpath(workspace);
  const rootReal = await fs.realpath(lexicalRoot);
  const historyReal = await fs.realpath(lexicalHistory);
  const insideWorkspace =
    isWithin(workspace, lexicalRoot) ||
    isWithin(workspace, lexicalHistory) ||
    isWithin(workspaceReal, rootReal) ||
    isWithin(workspaceReal, historyReal);
  return {
    root: rootReal,
    dialogHistory: historyReal,
    insideWorkspace,
  };
}

/**
 * Warnings about the model's ability to write audit files. The plugin writes
 * audit copies in the host process; model write isolation comes from the
 * session sandbox and approval policy.
 */
export function auditWarnings(
  destination: AuditDestination,
  policy: AuditIsolationPolicy,
): string[] {
  const warnings: string[] = [];
  if (destination.insideWorkspace) {
    warnings.push(
      `审计目录 ${destination.root} 位于机器人工作区内，模型可能具有写入权限；请将 auditDirectory 移到工作区外。`,
    );
  }
  const sandboxed =
    policy.permissionPreset === "workspace-write" ||
    policy.permissionPreset === "read-only";
  if (!sandboxed || policy.approvalPolicy !== "never") {
    warnings.push(
      `当前权限配置（permissionPreset=${policy.permissionPreset}，approvalPolicy=${policy.approvalPolicy}）可能允许模型写入工作区外路径；` +
        "审计隔离建议使用 workspace-write（或 read-only）并设置 approvalPolicy=never，且审计目录位于工作区外。",
    );
  }
  return warnings;
}
