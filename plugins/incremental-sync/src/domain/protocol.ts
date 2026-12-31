import type { PluginApi } from '@mokidown/sdk';

export type DiskFile = Awaited<ReturnType<PluginApi['workspace']['read']>>;

export interface Capabilities {
  service: string;
  plugins: { id: string; protocolVersion: number }[];
  instanceId: string;
  namespace: string;
}

/** 增量页和历史列表只携带元数据，读取指定版本才有正文。 */
export interface Snapshot {
  fileName?: string;
  rev: number;
  size?: number;
  checksum?: string;
  contentHash?: string;
  updatedAt?: number | string;
  restoredFrom?: number;
  deleted?: boolean;
  content?: string;
  compressed?: boolean;
  message?: string;
}

export interface RemoteFile extends Snapshot {
  fileId: string;
  fileName?: string;
}

export interface ChangesPage {
  changes: RemoteFile[];
  nextCursor: string;
  hasMore: boolean;
}

export interface EncodedDocument {
  content: string;
  compressed: boolean;
  size: number;
  checksum: string;
}

interface Mutation {
  baseRev: number;
  mutationId: string;
  restoredFrom?: number;
}

/** 网络中断后原样重放同一个 mutationId，删除请求不能携带正文。 */
export type Pending = {
  fileId: string;
  path: string;
  resolution: boolean;
} & (
  | { method: 'DELETE'; body: Mutation }
  | {
      method: 'PUT';
      body: Mutation &
        EncodedDocument & {
          fileName: string;
          encoding: 'UTF-8';
          lineEnding: 'CRLF' | 'LF';
        };
    }
);

interface FileRecord {
  path: string;
  rev: number;
  checksum: string;
  deleted: boolean;
  detached?: boolean;
  /** 本地路径已变，云端尚未确认的上一个路径。 */
  previousPath?: string;
  /** 接收云端移动前先持久化意图，用于中断后的安全接续。 */
  movingTo?: string;
}

/** 保持已有 v1 存储布局，升级后继续使用游标、冲突和待提交操作。 */
export interface SyncState {
  version: 1;
  cursor: string;
  moveCursor?: string;
  files: Record<string, FileRecord>;
  conflicts: Record<string, { path: string; targetPath?: string; localHash: string | null; remoteRev: number }>;
  pending: Pending | null;
  resolutions?: Record<string, { fileId: string; rev: number; checksum: string }>;
}

export interface Progress {
  phase: string;
  path?: string;
  state?: SyncState;
  resolved?: boolean;
  error?: boolean;
}

export interface SyncedFile {
  fileId: string;
  rev: number;
  path: string;
  checksum: string;
  size: number;
  content: string;
}

export interface ResolveOptions {
  expectedHash?: string | null;
  expectedRemoteRev?: number;
  content?: string;
}
