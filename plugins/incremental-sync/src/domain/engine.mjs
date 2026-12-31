const encoder = new TextEncoder();
// Preserve UTF-8 BOM as U+FEFF so decoding cannot change the hashed content.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_DECODED = 32 * 1024 * 1024;
/** 对正文的 UTF-8 字节计算摘要，用来比较本地、缓存与远端版本。 */
export const sha256 = async (value) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
/** 限制同步范围为工作区内非隐藏的 Markdown 和文本文件。 */
export function validPath(path) {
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
export async function decodeDocument(doc) {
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
async function encodeDocument(content) {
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
  return { content: btoa(binary), compressed: true, size: raw.length, checksum };
}

export class IncrementalSync {
  /** 建立当前工作区的同步状态与进度回调。 */
  constructor(sdk, report = () => {}, hooks = {}) {
    this.sdk = sdk;
    this.report = report;
    this.hooks = hooks;
    this.running = false;
    this.stopped = false;
    this.cancelled = false;
    this.activePath = null;
    this.fileErrors = new Map();
  }
  /** 终止本实例，阻止已发出的请求继续写回。 */
  stop() {
    this.stopped = true;
  }
  /** 在跨进程调用前后检查会话是否仍可用。 */
  async call(operation, ...args) {
    if (this.stopped) throw new Error('Plugin stopped');
    const result = await operation(...args);
    if (this.stopped) throw new Error('Plugin stopped');
    return result;
  }
  /** 通过宿主代理发起同步请求，限流时按退避策略重试。 */
  async request(path, method = 'GET', body) {
    for (let attempt = 0; ; attempt += 1) {
      const response = await this.call(this.sdk.net.request, path, { method, body });
      // The sync proxy rate-limits per client (token bucket). Retrying 429 here
      // keeps a large pull/upload from failing the whole cycle; the bucket
      // refills continuously, so exponential backoff recovers within seconds.
      if (response.status === 429 && attempt < 5) {
        const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 250;
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (response.status >= 400) {
        const error = new Error(response.data.message || `HTTP ${response.status}`);
        Object.assign(error, { status: response.status, data: response.data });
        throw error;
      }
      return response.data;
    }
  }
  /** 恢复同步数据库并初始化当前设备的同步游标。 */
  async initialize() {
    const context = await this.call(this.sdk.context);
    if (!context.endpoint || !context.workspace)
      throw new Error('请先在语言服务 → 服务插件中配置服务地址、访问密钥和目录。');
    const capability = await this.request('/capabilities');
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
    this.state = await this.call(this.sdk.storage.get, this.storageKey);
    if (!this.state) {
      const legacyKey = `state-${await sha256(`${context.endpoint}:${context.workspaceId}:${capability.instanceId}:${capability.namespace}`)}`;
      this.state = (await this.call(this.sdk.storage.get, legacyKey)) || {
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
    return this.call(this.sdk.storage.set, this.storageKey, this.state);
  }
  /** 冲突操作完成后清除过期状态并记录处理结果。 */
  finalizeResolution(fileId, path) {
    for (const [id, record] of Object.entries(this.state.files))
      if (id !== fileId && record.path === path) record.detached = true;
    for (const [id, other] of Object.entries(this.state.conflicts))
      if (other.path === path) delete this.state.conflicts[id];
    this.state.resolutions ||= {};
    this.state.resolutions[path] = {
      fileId,
      rev: this.state.files[fileId].rev,
      checksum: this.state.files[fileId].checksum,
    };
    this.fileErrors.delete(path);
  }
  /** 按顺序重试待提交的修改并记录远端确认的版本。 */
  async replayPending() {
    if (this.cancelled) return;
    const pending = this.state.pending;
    if (!pending) return;
    this.activePath = pending.path;
    this.report({ phase: '同步中…', path: pending.path, state: this.state });
    try {
      const doc = await this.request(
        `/sync/file/${encodeURIComponent(pending.fileId)}`,
        pending.method,
        pending.body,
      );
      this.state.files[pending.fileId] = {
        path: pending.path,
        rev: doc.rev,
        checksum: pending.body.checksum || '',
        deleted: pending.method === 'DELETE',
      };
      delete this.state.conflicts[pending.fileId];
      this.state.pending = null;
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
      if (error.status !== 409 || !['REV_CONFLICT', 'PATH_CONFLICT'].includes(error.data.code)) {
        this.fileErrors.set(pending.path, error.message);
        throw error;
      }
      const disk = await this.call(this.sdk.workspace.read, pending.path);
      const conflictId =
        error.data.code === 'PATH_CONFLICT' ? error.data.current.fileId : pending.fileId;
      this.state.conflicts[conflictId] = {
        path: pending.path,
        localHash: disk.checksum,
        remoteRev: error.data.current?.rev || 0,
      };
      this.state.pending = null;
      await this.save();
    } finally {
      this.activePath = null;
      this.report({ phase: '文件状态已更新', path: pending.path, state: this.state });
    }
  }
  /** 根据本地文件与基准版本生成可重放的待同步操作。 */
  async enqueue(fileId, path, rev, disk, resolution = false, restoredFrom) {
    const body =
      disk.content === null
        ? {}
        : {
            ...(await encodeDocument(disk.content)),
            fileName: path,
            encoding: 'UTF-8',
            lineEnding: disk.content.includes('\r\n') ? 'CRLF' : 'LF',
          };
    Object.assign(body, { baseRev: rev, mutationId: crypto.randomUUID() });
    if (resolution && Number.isSafeInteger(restoredFrom) && restoredFrom > 0)
      body.restoredFrom = restoredFrom;
    if (encoder.encode(JSON.stringify(body)).length > 3.5 * 1024 * 1024)
      throw new Error(`文件请求超过 3.5 MiB: ${path}`);
    this.state.pending = {
      fileId,
      path,
      method: disk.content === null ? 'DELETE' : 'PUT',
      body,
      resolution,
    };
    // Persist the immutable operation before its first network request.
    await this.save();
    await this.replayPending();
  }
  /** 检查磁盘变更后应用远端版本，避免静默覆盖本地修改。 */
  async applyRemote(doc, { force = false } = {}) {
    const record = this.state.files[doc.fileId];
    if (doc.deleted && !record) return;
    const path = record?.path || doc.fileName;
    if (!validPath(path)) throw new Error(`远端文档路径无效: ${path}`);
    const collision = Object.entries(this.state.files).some(
      ([id, other]) => id !== doc.fileId && !other.deleted && other.path === path,
    );
    const disk = await this.call(this.sdk.workspace.read, path);
    const remoteHash = doc.deleted ? null : doc.contentHash || doc.checksum;
    const localChanged = record
      ? disk.checksum !== (record.deleted ? null : record.checksum)
      : disk.content !== null;
    if (!force && (collision || (localChanged && disk.checksum !== remoteHash))) {
      this.state.conflicts[doc.fileId] = { path, localHash: disk.checksum, remoteRev: doc.rev };
      await this.save();
      return;
    }
    if (doc.deleted) {
      if (disk.content !== null) await this.call(this.sdk.workspace.delete, path, disk.checksum);
    } else {
      const content = await decodeDocument(doc);
      if (disk.checksum !== remoteHash)
        await this.call(this.sdk.workspace.write, path, content, disk.checksum);
    }
    this.state.files[doc.fileId] = {
      path,
      rev: doc.rev,
      checksum: remoteHash || '',
      deleted: !!doc.deleted,
    };
    delete this.state.conflicts[doc.fileId];
    await this.save();
  }
  /** 沿当前游标拉取并处理后续远端变更。 */
  async pull() {
    let more = true;
    while (more) {
      if (this.cancelled) return;
      const page = await this.request(
        `/sync/changes?cursor=${encodeURIComponent(this.state.cursor)}&limit=100`,
      );
      if (
        !Array.isArray(page?.changes) ||
        typeof page.nextCursor !== 'string' ||
        typeof page.hasMore !== 'boolean' ||
        (page.hasMore && page.nextCursor === this.state.cursor)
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
          this.state.files[change.fileId]?.detached ||
          (this.state.files[change.fileId]?.rev || 0) >= change.rev ||
          this.state.conflicts[change.fileId]
        )
          continue;
        const path = this.state.files[change.fileId]?.path || change.fileName;
        this.activePath = path || null;
        this.report({ phase: '同步中…', path, state: this.state });
        try {
          const doc = change.deleted
            ? change
            : await this.request(`/sync/file/${encodeURIComponent(change.fileId)}`);
          if (
            doc.fileId !== change.fileId ||
            !Number.isSafeInteger(doc.rev) ||
            doc.rev < change.rev
          )
            throw new Error('Remote document does not match the changes page');
          await this.applyRemote(doc);
          this.fileErrors.delete(path);
        } catch (error) {
          if (path) this.fileErrors.set(path, error.message);
          throw error;
        } finally {
          this.activePath = null;
          this.report({ phase: '文件状态已更新', path, state: this.state });
        }
      }
      this.state.cursor = page.nextCursor;
      await this.save();
      more = Boolean(page.hasMore);
    }
  }
  /** 递归扫描符合路径规则的工作区文件并汇总元信息。 */
  async scan(path = '', files = new Map(), depth = 0) {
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
    this.cancelled = true;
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
      await this.pull();
      const files = await this.scan();
      const byPath = new Map(
        Object.entries(this.state.files)
          .filter(([, record]) => !record.deleted && !record.detached)
          .map(([id, record]) => [record.path, { id, ...record }]),
      );
      const conflictPaths = new Set(
        Object.values(this.state.conflicts).map((conflict) => conflict.path),
      );
      for (const [path, disk] of files) {
        if (conflictPaths.has(path)) continue;
        const record = byPath.get(path);
        if (disk.content !== null && disk.checksum !== record?.checksum)
          await this.enqueue(record?.id || crypto.randomUUID(), path, record?.rev || 0, disk);
      }
      // Deletions are propagated only after a complete successful directory scan.
      for (const [fileId, record] of Object.entries(this.state.files)) {
        if (
          !record.deleted &&
          !record.detached &&
          !files.has(record.path) &&
          !this.state.conflicts[fileId]
        ) {
          const current = await this.call(this.sdk.workspace.read, record.path);
          if (current.content === null)
            await this.enqueue(fileId, record.path, record.rev, current);
        }
      }
      this.report({ phase: '已完成增量同步', state: this.state });
    } catch (error) {
      this.lastError = error.message;
      this.report({ phase: error.message, error: true, state: this.state });
    } finally {
      this.running = false;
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
  async resolve(fileId, choice, options = {}) {
    if (this.running) throw new Error('请等待当前同步结束');
    const conflict = this.state?.conflicts[fileId];
    if (!conflict) throw new Error('冲突状态已经改变，请重新打开对比');
    if (!['local', 'remote', 'merged'].includes(choice))
      throw new Error('Invalid resolution choice');
    this.running = true;
    this.activePath = conflict.path;
    this.report({ phase: '处理冲突中…', path: conflict.path, state: this.state });
    try {
      let disk = await this.call(this.sdk.workspace.read, conflict.path);
      if (
        disk.checksum !==
        (options.expectedHash === undefined ? conflict.localHash : options.expectedHash)
      )
        throw new Error('本地文件已改变，请重新读取后处理冲突');
      const remote = await this.request(`/sync/file/${encodeURIComponent(fileId)}`);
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
        if (this.state.conflicts[fileId] || this.state.pending)
          throw new Error('版本在提交期间改变，冲突尚未解决');
      } else await this.applyRemote(remote, { force: true });
      // A legacy service could create several IDs for one path. Selecting a
      // version chooses its identity; the other remote records remain intact.
      this.finalizeResolution(fileId, conflict.path);
      await this.save();
      this.report({
        phase: '冲突解决完成',
        path: conflict.path,
        resolved: true,
        state: this.state,
      });
      return { path: conflict.path, rev: this.state.files[fileId].rev };
    } catch (error) {
      this.fileErrors.set(conflict.path, error.message);
      throw error;
    } finally {
      this.running = false;
      this.activePath = null;
      this.report({ phase: '文件状态已更新', path: conflict.path, state: this.state });
    }
  }
}
