import { Inject, Injectable, PLUGIN_API, type PluginApi } from '@mokidown/sdk';
import { decodeDocument, sha256 } from '../domain/engine.js';
import type { Snapshot, SyncedFile } from '../domain/protocol.js';

@Injectable()
export class HistoryService {
  /** 与当前工作区的同步会话共用同一个宿主客户端。 */
  constructor(@Inject(PLUGIN_API) private readonly api: PluginApi) {}

  /** 保留旧版历史键格式，让升级前缓存的快照仍可读取。 */
  private key(fileId: string) {
    return 'history.' + fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  /** 无缓存或存储服务暂不可用时返回空列表，避免阻塞常规同步。 */
  private async cached(fileId: string): Promise<Snapshot[]> {
    const list = await this.api.storage.get<Snapshot[]>(this.key(fileId)).catch(() => null);
    return Array.isArray(list) ? list : [];
  }

  /** 仅保留最近十份小文件快照，对重复的同步结果只写入一次。 */
  async record({ fileId, rev, checksum, size, content, path }: SyncedFile) {
    if (
      !fileId ||
      !Number.isSafeInteger(rev) ||
      typeof content !== 'string' ||
      content.length > 512 * 1024
    )
      return;
    const list = await this.cached(fileId);
    if (list.some((entry) => entry.rev === rev)) return;
    const snapshot = { rev, checksum, size, content, fileName: path, updatedAt: Date.now() };
    await this.api.storage.set(this.key(fileId), [...list.slice(-9), snapshot]).catch(() => {});
  }

  /** 优先读取云端列表，旧服务缺少历史接口时再查本地快照或当前修订。 */
  async list(fileId: string) {
    const prefix = '/sync/file/' + encodeURIComponent(fileId);
    const response = await this.api.net
      .request<{ versions: Snapshot[] }>(prefix + '/versions')
      .catch(() => null);
    if (response?.status === 200 && Array.isArray(response.data?.versions))
      return {
        versions: response.data.versions.filter((entry) => !entry.deleted),
        emptyText: '暂无历史',
      };
    const cached = await this.cached(fileId);
    if (cached.length) return { versions: cached.slice().reverse(), emptyText: '暂无历史' };
    if (response?.status === 404) {
      const current = await this.api.net.request<Snapshot>(prefix).catch(() => null);
      if (current?.status === 200 && Number.isSafeInteger(current.data?.rev))
        return { versions: [current.data], emptyText: '暂无历史' };
    }
    return {
      versions: [],
      emptyText: response ? '云端历史不可用（HTTP ' + response.status + '）' : '无法连接同步服务',
    };
  }

  /** 只返回请求的修订，历史请求失败时核对缓存的修订号与正文摘要。 */
  async read(fileId: string, rev: number) {
    const detail = await this.api.net
      .request<Snapshot>('/sync/file/' + encodeURIComponent(fileId) + '/versions/' + rev)
      .catch(() => null);
    if (
      detail?.status === 200 &&
      detail.data?.rev === rev &&
      typeof detail.data.content === 'string'
    )
      return { content: await decodeDocument(detail.data), originalName: detail.data.fileName?.split('/').pop() };
    const cached = (await this.cached(fileId)).find((entry) => entry.rev === rev);
    if (typeof cached?.content === 'string' && (await sha256(cached.content)) === cached.checksum)
      return { content: cached.content, originalName: cached.fileName?.split('/').pop() };
    return null;
  }
}
