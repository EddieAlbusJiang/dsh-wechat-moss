import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { BridgeLogger } from "./log.js";

type ContextLike = {
  get(name: string): any;
};

interface OrganizerWorkspace {
  path: string;
  title?: string;
  readonly sessionIds: readonly string[];
  attachSession(sessionId: string): Promise<void>;
}

interface OrganizerRegistry {
  create(path: string, title?: string): Promise<OrganizerWorkspace>;
  resolveByPath(path: string): Promise<OrganizerWorkspace | undefined>;
  list(): OrganizerWorkspace[];
}

interface OrganizerSessionQuery {
  listSessions(): Promise<readonly any[]>;
}

interface MigrationState {
  version: 1;
  migratedWorkspacePaths: string[];
}

export interface WorkspaceOrganizerOptions {
  ctx: ContextLike;
  resolveWorkingDirectory: () => Promise<string>;
  title?: string;
  stateFile?: string;
  log: BridgeLogger;
  enabled: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Keeps WeChat conversations organized under a DSH Workspace.
 *
 * DSH groups sessions only through explicit Workspace membership; programmatic
 * Agents created by the bridge do not pass through the Web UI's attach path.
 * This organizer creates/reuses a Workspace for the bot working directory,
 * performs one migration of existing WeChat sessions, and attaches new
 * sessions as they are created. A failure never blocks message delivery.
 */
export class WorkspaceOrganizer {
  private workspacePromise?: Promise<OrganizerWorkspace | undefined>;
  private migrationPromise?: Promise<void>;
  private migratedPaths?: Set<string>;
  private stateLoaded = false;

  constructor(private readonly options: WorkspaceOrganizerOptions) {}

  /** Attach one newly created WeChat Session to the bot Workspace. */
  async attachNewSession(sessionId: string): Promise<void> {
    if (!this.options.enabled) return;
    const workspace = await this.ensureBotWorkspace();
    if (!workspace) return;
    const registry = this.registry();
    if (registry) {
      try {
        if (registry.list().some((item) => item.sessionIds.includes(sessionId))) {
          return;
        }
      } catch (error) {
        this.options.log.warn(
          `could not inspect DSH workspaces before attaching ${sessionId}: ${errorMessage(error)}`,
        );
      }
    }
    try {
      await workspace.attachSession(sessionId);
      this.options.log.info(
        `attached WeChat session ${sessionId} to workspace "${workspace.title ?? workspace.path}"`,
      );
    } catch (error) {
      this.options.log.warn(
        `could not attach new WeChat session ${sessionId} to workspace ${workspace.path}: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Migrate existing ungrouped WeChat sessions once for the bot Workspace.
   * Matching-cwd sessions join the bot Workspace; older sessions whose cwd owns
   * another registered Workspace join that Workspace. Existing attachments,
   * including manual moves, are left untouched.
   */
  async organizeExisting(): Promise<void> {
    if (!this.options.enabled) return;
    this.migrationPromise ??= this.runMigration().catch((error) => {
      this.options.log.warn(
        `could not organize WeChat sessions into workspaces: ${errorMessage(error)}`,
      );
    });
    await this.migrationPromise;
  }

  private async runMigration(): Promise<void> {
    const registry = this.registry();
    if (!registry || typeof registry.list !== "function") return;
    const query = this.sessionQuery();
    if (!query) return;
    const workspace = await this.ensureBotWorkspace();
    if (!workspace) return;

    const migrated = await this.loadMigrated();
    if (migrated.has(workspace.path)) return;

    const records = await query.listSessions();
    const accounted = new Set<string>();
    for (const item of registry.list()) {
      for (const sessionId of item.sessionIds) accounted.add(String(sessionId));
    }

    let attachedToBot = 0;
    let attachedElsewhere = 0;
    let leftUngrouped = 0;
    let failed = 0;
    for (const record of records) {
      const header = record?.header;
      if (!header || typeof header !== "object") continue;
      const sessionId = String(header.id ?? "");
      if (!sessionId.startsWith("weixin-")) continue;
      if (accounted.has(sessionId)) continue;
      const cwd = typeof header.cwd === "string" ? header.cwd : undefined;
      if (!cwd) {
        leftUngrouped += 1;
        continue;
      }

      let target: OrganizerWorkspace | undefined;
      if (cwd === workspace.path) {
        target = workspace;
      } else {
        try {
          target = await registry.resolveByPath(cwd);
        } catch {
          target = undefined;
        }
      }
      if (!target) {
        leftUngrouped += 1;
        continue;
      }
      try {
        await target.attachSession(sessionId);
        accounted.add(sessionId);
        if (target === workspace) attachedToBot += 1;
        else attachedElsewhere += 1;
      } catch (error) {
        failed += 1;
        this.options.log.warn(
          `could not attach older WeChat session ${sessionId} to workspace ${target.path}: ${errorMessage(error)}`,
        );
      }
    }

    await this.markMigrated(workspace.path);
    this.options.log.info(
      `WeChat workspace migration for ${workspace.path}: ` +
        `${attachedToBot} attached to "${workspace.title ?? workspace.path}", ` +
        `${attachedElsewhere} attached to existing workspace(s), ` +
        `${leftUngrouped} left ungrouped, ${failed} failed`,
    );
  }

  private async ensureBotWorkspace(): Promise<OrganizerWorkspace | undefined> {
    if (!this.options.enabled) return undefined;
    if (!this.workspacePromise) {
      this.workspacePromise = this.createOrReuseWorkspace().catch((error) => {
        this.options.log.warn(
          `could not prepare WeChat workspace: ${errorMessage(error)}`,
        );
        return undefined;
      });
    }
    const workspace = await this.workspacePromise;
    if (!workspace) this.workspacePromise = undefined;
    return workspace;
  }

  private async createOrReuseWorkspace(): Promise<OrganizerWorkspace | undefined> {
    const registry = this.registry();
    if (!registry) return undefined;
    const directory = await this.options.resolveWorkingDirectory();
    const existing = await registry.resolveByPath(directory).catch(() => undefined);
    if (existing) {
      this.options.log.info(
        `using workspace "${existing.title ?? existing.path}" at ${existing.path} for WeChat sessions`,
      );
      return existing;
    }
    const created = this.options.title
      ? await registry.create(directory, this.options.title)
      : await registry.create(directory);
    this.options.log.info(
      `created workspace "${created.title ?? created.path}" at ${created.path} for WeChat sessions`,
    );
    return created;
  }

  private registry(): OrganizerRegistry | undefined {
    const registry = this.options.ctx.get("workspaceRegistry");
    if (
      !registry ||
      typeof registry.create !== "function" ||
      typeof registry.resolveByPath !== "function" ||
      typeof registry.list !== "function"
    ) {
      return undefined;
    }
    return registry as OrganizerRegistry;
  }

  private sessionQuery(): OrganizerSessionQuery | undefined {
    const query = this.options.ctx.get("sessionQuery");
    if (!query || typeof query.listSessions !== "function") return undefined;
    return query as OrganizerSessionQuery;
  }

  private async loadMigrated(): Promise<Set<string>> {
    if (this.stateLoaded) return this.migratedPaths!;
    this.stateLoaded = true;
    const migrated = new Set<string>();
    const file = this.options.stateFile;
    if (file) {
      try {
        const raw = await fs.readFile(file, "utf8");
        const parsed = JSON.parse(raw) as Partial<MigrationState>;
        if (
          parsed?.version === 1 &&
          Array.isArray(parsed.migratedWorkspacePaths)
        ) {
          for (const item of parsed.migratedWorkspacePaths) {
            if (typeof item === "string") migrated.add(item);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.options.log.warn(
            `could not read workspace migration state ${file}: ${errorMessage(error)}`,
          );
        }
      }
    }
    this.migratedPaths = migrated;
    return migrated;
  }

  private async markMigrated(workspacePath: string): Promise<void> {
    const migrated = await this.loadMigrated();
    migrated.add(workspacePath);
    const file = this.options.stateFile;
    if (!file) return;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}.tmp`;
      const state: MigrationState = {
        version: 1,
        migratedWorkspacePaths: [...migrated],
      };
      try {
        await fs.writeFile(temporary, JSON.stringify(state, null, 2), {
          encoding: "utf8",
          mode: 0o600,
        });
        await fs.rename(temporary, file);
      } finally {
        await fs.rm(temporary, { force: true }).catch(() => undefined);
      }
    } catch (error) {
      this.options.log.warn(
        `could not write workspace migration state ${file}: ${errorMessage(error)}`,
      );
    }
  }
}
