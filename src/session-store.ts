import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** The active DSH session and optional compaction context for one WeChat peer. */
export interface PeerSession {
  sessionId: string;
  createdAt: number;
  /** Summary carried into the new session after `/compact`. */
  summary?: string;
}

type StoreData = {
  version: 1;
  peers: Record<string, PeerSession>;
};

function peerKey(accountId: string, userId: string): string {
  return JSON.stringify([accountId, userId]);
}

function emptyStore(): StoreData {
  return { version: 1, peers: {} };
}

/**
 * Small JSON-backed map from a WeChat peer to its active DSH Session id.
 * Writes are serialized and atomically replaced. When no file is supplied the
 * store is in-memory, which keeps unit tests independent of $DSH_HOME.
 */
export class SessionStore {
  private data: StoreData | undefined;
  private loading: Promise<StoreData> | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath?: string) {}

  async ensurePeer(
    accountId: string,
    userId: string,
    fallbackSessionId: string,
  ): Promise<PeerSession> {
    const key = peerKey(accountId, userId);
    return this.mutate((data) => {
      const existing = data.peers[key];
      if (existing) return existing;
      const created: PeerSession = {
        sessionId: fallbackSessionId,
        createdAt: Date.now(),
      };
      data.peers[key] = created;
      return created;
    });
  }

  async getPeer(accountId: string, userId: string): Promise<PeerSession | undefined> {
    const data = await this.load();
    return data.peers[peerKey(accountId, userId)];
  }

  async setPeer(
    accountId: string,
    userId: string,
    record: PeerSession,
  ): Promise<void> {
    await this.mutate((data) => {
      data.peers[peerKey(accountId, userId)] = record;
    });
  }

  private async load(): Promise<StoreData> {
    if (this.data) return this.data;
    if (!this.filePath) {
      this.data = emptyStore();
      return this.data;
    }
    this.loading ??= this.readFile();
    this.data = await this.loading;
    return this.data;
  }

  private async readFile(): Promise<StoreData> {
    const file = this.filePath;
    if (!file) return emptyStore();
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as StoreData;
      if (
        parsed?.version !== 1 ||
        typeof parsed.peers !== "object" ||
        parsed.peers === null ||
        Array.isArray(parsed.peers)
      ) {
        throw new Error("invalid session store shape");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
      throw new Error(`could not read WeChat session store ${file}: ${String(error)}`);
    }
  }

  private async persist(data: StoreData): Promise<void> {
    if (!this.filePath) return;
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(data, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      await fs.rename(temporary, this.filePath);
    } finally {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async mutate<T>(update: (data: StoreData) => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const data = structuredClone(await this.load());
      const result = await update(data);
      await this.persist(data);
      this.data = data;
      return result;
    };
    const next = this.writes.catch(() => undefined).then(run);
    this.writes = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
