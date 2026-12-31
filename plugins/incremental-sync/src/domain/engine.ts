import type { PluginApi } from '@mokidown/sdk';
import type {
  Capabilities,
  ChangesPage,
  DiskFile,
  EncodedDocument,
  Progress,
  RemoteFile,
  ResolveOptions,
  Snapshot,
  SyncedFile,
  SyncState,
} from './protocol.js';

interface Failure {
  message?: string;
  code?: string;
  current?: RemoteFile | null;
}

/** 保留 HTTP 状态和服务端冲突快照，用于区分版本冲突与可重试的网络错误。 */
class SyncRequestError extends Error {
  readonly status: number;
  readonly data: Failure;

  /** 将错误响应转换为可显示的消息，缺少正文时显示 HTTP 状态。 */
  constructor(status: number, data: Failure) {
    super(data?.message || `HTTP ${status}`);
    this.status = status;
    this.data = data ?? {};
  }
}

/** 统一宿主抛出的字符串与 JavaScript 异常，供文件徽章和状态栏显示。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const encoder = new TextEncoder();
// Preserve UTF-8 BOM as U+FEFF so decoding cannot change the hashed content.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_DECODED = 32 * 1024 * 1024;
/** 对正文的 UTF-8 字节计算摘要，用来比较本地、缓存与远端版本。 */
export const sha256 = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
/** 限制同步范围为工作区内非隐藏的 Markdown 和文本文件。 */
export function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 4096 &&
    !path.includes('\\') &&
    path
      .split('/')
      .every(
        (part) =>
          part && part !== '.' && part !== '..' && !part.includes(':') && !part.startsWith('.'),
      ) &&
    /\.(md|markdown|txt)$/i.test(path)
  );
}

/** 在大小上限内解压远端正文并核对字节长度和内容摘要。 */
export async function decodeDocument(
  doc: Pick<Snapshot, 'content' | 'compressed' | 'size' | 'contentHash' | 'checksum'>,
) {
  if (typeof doc.content !== 'string') throw new Error('Missing remote document content');
  let bytes;
  if (doc.compressed) {
    const compressed = Uint8Array.from(atob(doc.content), (char) => char.charCodeAt(0));
    const reader = new Blob([compressed])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'))
      .getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > MAX_DECODED) throw new Error('Remote document exceeds 32 MiB');
        chunks.push(chunk.value);
      }
    } finally {
      await reader.cancel();
    }
    bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  } else bytes = encoder.encode(doc.content);
  if (bytes.length > MAX_DECODED || bytes.length !== doc.size)
    throw new Error('Remote document size mismatch');
  const content = decoder.decode(bytes);
  if ((await sha256(content)) !== (doc.contentHash || doc.checksum))
    throw new Error('Remote document checksum mismatch');
  return content;
}

/** 按正文大小决定是否压缩，保留原始字节长度和摘要供远端校验。 */
async function encodeDocument(content: string): Promise<EncodedDocument> {
  const raw = encoder.encode(content);
  if (raw.length > MAX_DECODED) throw new Error('Document exceeds 32 MiB');
  const checksum = await sha256(content);
  if (raw.length < 16384) return { content, compressed: false, size: raw.length, checksum };
  const bytes = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer(),
  );
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32768)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
  return {
    content: btoa(binary),
    compressed: true,
    size: raw.length,
    checksum,
  };
}

export class IncrementalSync {
  private readonly sdk: PluginApi;
  private readonly report: (update: Progress) => void;
  private readonly hooks: { onSynced?: (file: SyncedFile) => Promise<void> };
  private storageKey = '';
  private supportsMoves = false;
  private stopped = false;
  private cancelled = false;
  private queued = false;
  running = false;
  state?: SyncState;
  activePath: string | null = null;
  lastError: string | null = null;
  readonly fileErrors = new Map<string, string>();

  /** 引擎初始化前允许界面读取空状态，但禁止使用空索引开始同步或写入存储。 */
  private get current(): SyncState {
    if (!this.state) throw new Error('尚未加载工作区同步状态');
    return this.state;
  }

  /** 建立当前工作区的同步状态与进度回调。 */
  constructor(
    sdk: PluginApi,
    report: (update: Progress) => void = () => {},
    hooks: { onSynced?: (file: SyncedFile) => Promise<void> } = {},
  ) {
    this.sdk = sdk;
    this.report = report;
    this.hooks = hooks;
  }
  /** 终止本实例，阻止已发出的请求继续写回。 */
  stop() {
    this.stopped = true;
  }
  /** 在跨进程调用前后检查会话是否仍可用。 */
  private async call<A extends unknown[], R>(
    operation: (...args: A) => Promise<R>,
    ...args: A
  ): Promise<R> {
    if (this.stopped) throw new Error('Plugin stopped');
    const result = await operation(...args);
    if (this.stopped) throw new Error('Plugin stopped');
    return result;
  }
  /** 通过宿主代理发起同步请求，限流时按退避策略重试。 */
  private async request<T>(
    path: string,
    method: 'GET' | 'PUT' | 'DELETE' = 'GET',
    body?: unknown,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.call(this.sdk.net.request<T | Failure>, path, { method, body });
      // The sync proxy rate-limits per client (token bucket). Retrying 429 here
      // keeps a large pull/upload from failing the whole cycle; the bucket
      // refills continuously, so exponential backoff recovers within seconds.
      if (response.status === 429 && attempt < 5) {
        const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 250;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (response.status >= 400) {
        throw new SyncRequestError(response.status, response.data as Failure);
      }
      return response.data as T;
    }
  }
  /** 恢复同步数据库并初始化当前设备的同步游标。 */
  async initialize() {
    const context = await this.call(this.sdk.context);
    if (!context.endpoint) throw new Error('请先填写本机端口或服务地址。');
    if (!context.workspace) throw new Error('请选择允许同步的目录。');
    this.supportsMoves = Boolean(context.capabilities?.includes('workspace.moves'));
    const capability = await this.request<Capabilities>('/capabilities');
    if (
      capability.service !== 'mokidown-plugin-server' ||
      !capability.plugins?.some((entry) => entry.id === 'cloud-sync' && entry.protocolVersion === 3)
    )
      throw new Error('服务未启用 cloud-sync v3 插件');
    if (!capability.instanceId || !capability.namespace)
      throw new Error('服务缺少实例或工作区标识');
    // LAN and tunnel URLs can point at the same service. Keep its incremental
    // cursor and pending mutation across endpoint changes.
    this.storageKey = `state-${await sha256(`${context.workspaceId}:${capability.instanceId}:${capability.namespace}`)}`;
    this.state = await this.call(this.sdk.storage.get<SyncState>, this.storageKey);
    if (!this.state) {
      const legacyKey = `state-${await sha256(`${context.endpoint}:${context.workspaceId}:${capability.instanceId}:${capability.namespace}`)}`;
      this.state = (await this.call(this.sdk.storage.get<SyncState>, legacyKey)) || {
        version: 1,
        cursor: '',
        files: {},
        conflicts: {},
        pending: null,
      };
      await this.save();
    }
  }
  /** 把待提交操作和本地文件索引写入插件存储。 */
  save() {
    return this.call(this.sdk.storage.set, this.storageKey, this.current);
  }
  /** 冲突操作完成后清除过期状态并记录处理结果。 */
  finalizeResolution(fileId: string, path: string) {
    for (const [id, record] of Object.entries(this.current.files))
      if (id !== fileId && record.path === path) record.detached = true;
    for (const [id, other] of Object.entries(this.current.conflicts))
      if (other.path === path) delete this.current.conflicts[id];
    this.current.resolutions ||= {};
    this.current.resolutions[path] = {
      fileId,
      rev: this.current.files[fileId].rev,
      checksum: this.current.files[fileId].checksum,
    };
    this.fileErrors.delete(path);
  }
  /** 按顺序重试待提交的修改并记录远端确认的版本。 */
  async replayPending() {
    if (this.cancelled) return;
    const pending = this.current.pending;
    if (!pending) return;
    this.activePath = pending.path;
    this.report({ phase: '同步中…', path: pending.path, state: this.state });
    try {
      const doc = await this.request<RemoteFile>(
        `/sync/file/${encodeURIComponent(pending.fileId)}`,
        pending.method,
        pending.body,
      );
      this.current.files[pending.fileId] = {
        path: pending.path,
        rev: doc.rev,
        checksum: pending.method === 'PUT' ? pending.body.checksum : '',
        deleted: pending.method === 'DELETE',
      };
      delete this.current.conflicts[pending.fileId];
      this.current.pending = null;
      this.fileErrors.delete(pending.path);
      if (pending.resolution) this.finalizeResolution(pending.fileId, pending.path);
      await this.save();
      if (pending.method !== 'DELETE') {
        await this.hooks?.onSynced?.({
          fileId: pending.fileId,
          path: pending.path,
          rev: doc.rev,
          checksum: pending.body.checksum,
          size: pending.body.size,
          content: await decodeDocument(pending.body),
        });
      }
      if (pending.resolution)
        this.report({
          phase: '冲突解决完成',
          path: pending.path,
          resolved: true,
          state: this.state,
        });
    } catch (error) {
      if (
        !(error instanceof SyncRequestError) ||
        error.status !== 409 ||
        !(
          error.data.code === 'REV_CONFLICT' ||
          (error.data.code === 'PATH_CONFLICT' && error.data.current?.fileId)
        )
      ) {
        this.fileErrors.set(pending.path, messageOf(error));
        throw error;
      }
      const disk = await this.call(this.sdk.workspace.read, pending.path);
      const conflictId =
        error.data.code === 'PATH_CONFLICT' && !this.current.files[pending.fileId]
          ? (error.data.current?.fileId ?? pending.fileId)
          : pending.fileId;
      this.current.conflicts[conflictId] = {
        path: pending.path,
        localHash: disk.checksum,
        remoteRev: error.data.current?.rev || 0,
      };
      this.current.pending = null;
      await this.save();
    } finally {
      this.activePath = null;
      this.report({
        phase: '文件状态已更新',
        path: pending.path,
        state: this.state,
      });
    }
  }
  /** 根据本地文件与基准版本生成可重放的待同步操作。 */
  async enqueue(
    fileId: string,
    path: string,
    rev: number,
    disk: DiskFile,
    resolution = false,
    restoredFrom?: number,
  ) {
    const mutation = {
      baseRev: rev,
      mutationId: crypto.randomUUID(),
      ...(resolution &&
      restoredFrom !== undefined &&
      Number.isSafeInteger(restoredFrom) &&
      restoredFrom > 0
        ? { restoredFrom }
        : {}),
    };
    const common = { fileId, path, resolution };
    const pending: NonNullable<SyncState['pending']> =
      disk.content === null
        ? { ...common, method: 'DELETE', body: mutation }
        : {
            ...common,
            method: 'PUT',
            body: {
              ...mutation,
              ...(await encodeDocument(disk.content)),
              fileName: path,
              encoding: 'UTF-8',
              lineEnding: disk.content.includes('\r\n') ? 'CRLF' : 'LF',
            },
          };
    if (encoder.encode(JSON.stringify(pending.body)).length > 3.5 * 1024 * 1024)
      throw new Error(`文件请求超过 3.5 MiB: ${path}`);
    this.current.pending = pending;
    // Persist the immutable operation before its first network request.
    await this.save();
    await this.replayPending();
  }
  /** 把索引、冲突状态和路径相关的提示一起迁往新路径，保留版本基线和稳定的文件 ID。 */
  private relink(id: string, to: string) {
    const record = this.current.files[id];
    const from = record.path;
    record.previousPath ??= from;
    record.path = to;
    if (record.previousPath === to) delete record.previousPath;
    const conflict = this.current.conflicts[id];
    if (conflict) conflict.path = to;
    const resolution = this.current.resolutions?.[from];
    if (resolution && this.current.resolutions) {
      this.current.resolutions[to] = resolution;
      delete this.current.resolutions[from];
    }
    this.fileErrors.delete(from);
  }

  /** 读取宿主确认的移动并串联连续改名。只在旧路径消失且目标未被另一份记录占用时接续。 */
  private async followMoves() {
    if (!this.supportsMoves) return;
    type Move = { id: string; from: string; to: string };
    const receipts = await this.call(() => this.sdk.rpc<Move[]>('fs.moves'));
    const cursor = receipts.at(-1)?.id;
    if (!cursor || cursor === this.current.moveCursor) return;
    const start = receipts.findIndex((item) => item.id === this.current.moveCursor) + 1;
    const files = Object.entries(this.current.files).filter(([, item]) => !item.deleted && !item.detached);
    const paths = new Map(files.map(([, item]) => [item.path, item.path]));
    for (const move of receipts.slice(start)) {
      if (!validPath(move.from) || !validPath(move.to)) continue;
      const original = paths.get(move.from);
      if (!original || paths.has(move.to)) continue;
      paths.delete(move.from);
      paths.set(move.to, original);
    }
    const owners = new Map(files.map(([id, item]) => [item.path, id]));
    for (const [to, from] of paths) {
      const id = owners.get(from);
      if (!id || to === from || owners.has(to)) continue;
      const before = await this.call(this.sdk.workspace.read, from);
      const after = await this.call(this.sdk.workspace.read, to);
      if (before.content === null && after.content !== null) this.relink(id, to);
    }
    this.current.moveCursor = cursor;
    await this.save();
  }

  /** 外部改名缺少操作记录。仅匹配唯一且非空、正文逐字相同的一对消失和新增文件。 */
  private async matchUnchangedMoves(files: Map<string, DiskFile>) {
    const existing = Object.entries(this.current.files).filter(([, item]) => !item.deleted && !item.detached);
    const known = new Set(existing.map(([, item]) => item.path));
    const unique = new Map<string, string | null>();
    for (const [path, file] of files) {
      if (file.content && file.checksum) unique.set(file.checksum, unique.has(file.checksum) ? null : path);
    }
    const seen = new Set<string>();
    for (const [, record] of existing) {
      if (seen.has(record.checksum)) unique.delete(record.checksum);
      seen.add(record.checksum);
    }
    let changed = false;
    for (const [id, record] of existing) {
      const target = unique.get(record.checksum);
      if (!target || known.has(target) || files.has(record.path) || this.current.conflicts[id] ||
          Object.values(this.current.conflicts).some((item) => item.path === target || item.targetPath === target)) continue;
      if ((await this.call(this.sdk.workspace.read, record.path)).content !== null) continue;
      this.relink(id, target);
      changed = true;
    }
    if (changed) await this.save();
  }

  /** 旧路径只在本机没有修改时自动移动。先记录意图，断电重试时不覆盖已存在的另一份文件。 */
  private async receiveMove(doc: RemoteFile, target: string, force: boolean) {
    const record = this.current.files[doc.fileId];
    const from = record.path;
    const disk = await this.call(this.sdk.workspace.read, from);
    const next = await this.call(this.sdk.workspace.read, target);
    const occupied = Object.entries(this.current.files).some(([id, file]) =>
      id !== doc.fileId && !file.deleted && !file.detached && file.path === target);
    const resumed = record.movingTo === target && disk.content === null && next.checksum === record.checksum;
    if (occupied || (!resumed && (next.content !== null || !disk.checksum ||
        (!force && (disk.checksum !== record.checksum || record.previousPath))))) {
      if (force) throw new Error('目标已存在或源文件已移动，请先核对两份文件');
      this.current.conflicts[doc.fileId] = {
        path: from, targetPath: target, localHash: disk.checksum, remoteRev: doc.rev,
      };
      await this.save();
      return false;
    }
    if (!resumed) {
      if (!this.supportsMoves) throw new Error('当前编辑器无法安全移动文件，请升级 MokiDown 后重试');
      record.movingTo = target;
      await this.save();
      const moved = await this.call(() => this.sdk.rpc<boolean>('fs.move', {
        path: from, destination: target, expectedHash: disk.checksum,
      }));
      if (!moved) throw new Error('未能移动工作区文件');
    }
    this.relink(doc.fileId, target);
    delete record.movingTo;
    delete record.previousPath;
    await this.save();
    return true;
  }

  /** 检查磁盘变更后应用远端版本，避免静默覆盖本地修改。 */
  async applyRemote(doc: RemoteFile, { force = false } = {}) {
    const record = this.current.files[doc.fileId];
    if (doc.deleted && !record) return;
    let movedContent: string | undefined;
    if (record && !record.deleted && !doc.deleted && doc.fileName && doc.fileName !== record.path) {
      if (!validPath(doc.fileName)) throw new Error('远端移动目标不在同步范围内');
      movedContent = await decodeDocument(doc);
      if (!await this.receiveMove(doc, doc.fileName, force)) return;
    }
    const path = record?.path || doc.fileName;
    if (!validPath(path)) throw new Error(`远端文档路径无效: ${path}`);
    const collision = Object.entries(this.current.files).some(
      ([id, other]) => id !== doc.fileId && !other.deleted && other.path === path,
    );
    const disk = await this.call(this.sdk.workspace.read, path);
    const remoteHash = doc.deleted ? null : doc.contentHash || doc.checksum;
    const localChanged = record
      ? disk.checksum !== (record.deleted ? null : record.checksum)
      : disk.content !== null;
    if (!force && (collision || (doc.deleted && record?.previousPath) || (localChanged && disk.checksum !== remoteHash))) {
      this.current.conflicts[doc.fileId] = {
        path,
        localHash: disk.checksum,
        remoteRev: doc.rev,
      };
      await this.save();
      return;
    }
    if (doc.deleted) {
      if (disk.content !== null) {
        if (!disk.checksum) throw new Error('本地文件缺少校验值，已停止删除');
        await this.call(this.sdk.workspace.delete, path, disk.checksum);
      }
    } else {
      const content = movedContent ?? await decodeDocument(doc);
      if (disk.checksum !== remoteHash)
        await this.call(this.sdk.workspace.write, path, content, disk.checksum);
    }
    this.current.files[doc.fileId] = {
      path,
      rev: doc.rev,
      checksum: remoteHash || '',
      deleted: !!doc.deleted,
    };
    delete this.current.conflicts[doc.fileId];
    await this.save();
  }
  /** 沿当前游标拉取并处理后续远端变更。 */
  async pull() {
    let more = true;
    while (more) {
      if (this.cancelled) return;
      const page = await this.request<ChangesPage>(
        `/sync/changes?cursor=${encodeURIComponent(this.current.cursor)}&limit=100`,
      );
      if (
        !Array.isArray(page?.changes) ||
        typeof page.nextCursor !== 'string' ||
        typeof page.hasMore !== 'boolean' ||
        (page.hasMore && page.nextCursor === this.current.cursor)
      )
        throw new Error(
          'SYNC_PROTOCOL_MISMATCH: 服务端增量分页协议不完整，请升级服务端；需要 changes、nextCursor 和 hasMore，不能用旧版 cursor 响应代替。',
        );
      for (const change of page.changes) {
        if (this.cancelled) return;
        if (
          !/^[a-zA-Z0-9_.:-]{1,128}$/.test(change.fileId || '') ||
          ['__proto__', 'constructor', 'prototype'].includes(change.fileId) ||
          !Number.isSafeInteger(change.rev) ||
          change.rev < 1
        )
          throw new Error('Invalid change entry');
        if (
          this.current.files[change.fileId]?.detached ||
          (this.current.files[change.fileId]?.rev || 0) >= change.rev ||
          this.current.conflicts[change.fileId]
        )
          continue;
        const path = this.current.files[change.fileId]?.path || change.fileName;
        this.activePath = path || null;
        this.report({ phase: '同步中…', path, state: this.state });
        try {
          const doc = change.deleted
            ? change
            : await this.request<RemoteFile>(`/sync/file/${encodeURIComponent(change.fileId)}`);
          if (
            doc.fileId !== change.fileId ||
            !Number.isSafeInteger(doc.rev) ||
            doc.rev < change.rev
          )
            throw new Error('Remote document does not match the changes page');
          await this.applyRemote(doc);
          if (path) this.fileErrors.delete(path);
        } catch (error) {
          if (path) this.fileErrors.set(path, messageOf(error));
          throw error;
        } finally {
          this.activePath = null;
          this.report({ phase: '文件状态已更新', path, state: this.state });
        }
      }
      this.current.cursor = page.nextCursor;
      await this.save();
      more = Boolean(page.hasMore);
    }
  }
  /** 递归扫描符合路径规则的工作区文件并汇总元信息。 */
  async scan(
    path = '',
    files = new Map<string, DiskFile>(),
    depth = 0,
  ): Promise<Map<string, DiskFile>> {
    if (depth > 32 || files.size > 10000) throw new Error('目录过深或文件超过 10000 个');
    const entries = await this.call(this.sdk.workspace.list, path);
    for (const entry of entries) {
      if (
        !entry.name ||
        entry.name.includes('/') ||
        entry.name.includes('\\') ||
        entry.name === '.' ||
        entry.name === '..'
      )
        throw new Error('Invalid directory entry');
      const relative = path ? `${path}/${entry.name}` : entry.name;
      if (entry.directory) await this.scan(relative, files, depth + 1);
      else if (validPath(relative))
        files.set(relative, await this.call(this.sdk.workspace.read, relative));
    }
    return files;
  }
  /** 请求当前同步周期让出执行权，供冲突操作使用。 */
  cancelCycle() {
    if (this.running) this.cancelled = true;
  }

  /** 串行执行拉取、扫描与提交，避免多个周期并发写入。 */
  async cycle() {
    if (this.stopped) return;
    // A manual click while a cycle is running must not be dropped; queue it.
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = true;
    this.lastError = null;
    this.report({ phase: '同步中…', state: this.state });
    try {
      if (!this.state) await this.initialize();
      this.report({ phase: '同步中…', state: this.state });
      await this.replayPending();
      if (this.cancelled) return;
      await this.followMoves();
      await this.pull();
      if (this.cancelled) return;
      const files = await this.scan();
      if (this.cancelled) return;
      const cursor = this.current.moveCursor;
      await this.followMoves();
      if (cursor !== this.current.moveCursor) {
        // 扫描期间发生移动，丢弃这份跨时刻的列表，避免旧路径被再次上传或删除。
        this.queued = true;
        return;
      }
      await this.matchUnchangedMoves(files);
      const byPath = new Map(
        Object.entries(this.current.files)
          .filter(([, record]) => !record.deleted && !record.detached)
          .map(([id, record]) => [record.path, { id, ...record }]),
      );
      const conflictPaths = new Set(
        Object.values(this.current.conflicts).flatMap((conflict) => [conflict.path, conflict.targetPath]),
      );
      for (const [path, disk] of files) {
        if (this.cancelled) return;
        if (conflictPaths.has(path)) continue;
        const record = byPath.get(path);
        if (disk.content !== null && (disk.checksum !== record?.checksum || record?.previousPath))
          await this.enqueue(record?.id || crypto.randomUUID(), path, record?.rev || 0, disk);
      }
      // Deletions are propagated only after a complete successful directory scan.
      for (const [fileId, record] of Object.entries(this.current.files)) {
        if (this.cancelled) return;
        if (
          !record.deleted &&
          !record.detached &&
          !files.has(record.path) &&
          !this.current.conflicts[fileId]
        ) {
          const current = await this.call(this.sdk.workspace.read, record.path);
          if (current.content === null)
            await this.enqueue(fileId, record.path, record.rev, current);
        }
      }
      this.report({ phase: '已完成增量同步', state: this.state });
    } catch (error) {
      this.lastError = messageOf(error);
      this.report({ phase: this.lastError, error: true, state: this.state });
    } finally {
      this.running = false;
      this.cancelled = false;
      this.report({
        phase: this.lastError || '文件状态已更新',
        ...(this.lastError ? { error: true } : {}),
        state: this.state,
      });
      if (this.queued) {
        this.queued = false;
        void this.cycle();
      }
    }
  }
  /** 检查版本和校验值后按用户选择提交冲突解决结果。 */
  async resolve(
    fileId: string,
    choice: 'local' | 'remote' | 'merged',
    options: ResolveOptions = {},
  ) {
    if (this.running) throw new Error('请等待当前同步结束');
    const conflict = this.state?.conflicts[fileId];
    if (!conflict) throw new Error('冲突状态已经改变，请重新打开对比');
    if (!['local', 'remote', 'merged'].includes(choice))
      throw new Error('Invalid resolution choice');
    this.running = true;
    this.activePath = conflict.path;
    this.report({
      phase: '处理冲突中…',
      path: conflict.path,
      state: this.state,
    });
    try {
      let disk = await this.call(this.sdk.workspace.read, conflict.path);
      if (
        disk.checksum !==
        (options.expectedHash === undefined ? conflict.localHash : options.expectedHash)
      )
        throw new Error('本地文件已改变，请重新读取后处理冲突');
      const remote = await this.request<RemoteFile>(`/sync/file/${encodeURIComponent(fileId)}`);
      if (options.expectedRemoteRev !== undefined && remote.rev !== options.expectedRemoteRev)
        throw new Error('云端版本已改变，请重新打开对比');
      if (choice === 'merged') {
        if (typeof options.content !== 'string') throw new Error('Missing merged content');
        if (options.content !== disk.content)
          await this.call(this.sdk.workspace.write, conflict.path, options.content, disk.checksum);
        disk = await this.call(this.sdk.workspace.read, conflict.path);
      }
      if (choice === 'local' || choice === 'merged') {
        await this.enqueue(fileId, conflict.path, remote.rev, disk, true, remote.rev);
        if (this.current.conflicts[fileId] || this.current.pending)
          throw new Error('版本在提交期间改变，冲突尚未解决');
      } else await this.applyRemote(remote, { force: true });
      // A legacy service could create several IDs for one path. Selecting a
      // version chooses its identity; the other remote records remain intact.
      const finalPath = this.current.files[fileId].path;
      this.finalizeResolution(fileId, finalPath);
      await this.save();
      this.report({
        phase: '冲突解决完成',
        path: conflict.path,
        resolved: true,
        state: this.state,
      });
      return { path: finalPath, rev: this.current.files[fileId].rev };
    } catch (error) {
      this.fileErrors.set(conflict.path, messageOf(error));
      throw error;
    } finally {
      this.running = false;
      this.activePath = null;
      this.report({
        phase: '文件状态已更新',
        path: conflict.path,
        state: this.state,
      });
    }
  }
}
