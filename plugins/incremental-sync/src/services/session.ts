import type { PluginApi, StatusItem, VersionItem } from '@mokidown/sdk';
import type { Snapshot, SyncedFile } from '../domain/protocol.js';
import { IncrementalSync, sha256 } from '../domain/engine.js';
import { ICONS, BADGES } from '../views/icons.js';
import { formatPluginTime, formatPluginBytes, toTimestamp } from '../views/format.js';

/** 为单个工作区创建引擎、版本缓存与合并刷新的界面状态。 */
export function createSession(sdk: PluginApi) {
  let scheduled: ReturnType<typeof setTimeout> | undefined,
    disposed = false,
    publishing = false,
    again = false,
    versionTarget: {
      fileId: string;
      path: string;
      rev: number;
      fetchedAt: number;
    } | null = null;
  // Storage keys only allow [a-zA-Z0-9_.-], so normalise the file id.
  /** 生成符合插件存储键规则的快照索引。 */
  const historyKey = (fileId: string) =>
    'history.' + String(fileId).replace(/[^a-zA-Z0-9_-]/g, '_');
  // Keep a local snapshot history so cloud history works even with servers
  // that do not store revisions (and gives us the content for diffs).
  /** 只缓存最近十次小型快照，供没有历史正文的旧服务端回退。 */
  const recordSnapshot = async ({ fileId, rev, checksum, size, content }: SyncedFile) => {
    if (!fileId || !Number.isSafeInteger(rev) || typeof content !== 'string') return;
    if (content.length > 512 * 1024) return;
    const key = historyKey(fileId);
    const stored = await sdk.storage.get<Snapshot[]>(key).catch(() => null);
    const list = Array.isArray(stored) ? stored : [];
    if (list.some((entry) => entry.rev === rev)) return;
    list.push({ rev, checksum, size, content, updatedAt: Date.now() });
    await sdk.storage.set(key, list.slice(-10)).catch(() => {});
  };
  const statusIds = new Set<string>(),
    presentations = new Map<string, string>();
  /** 根据同步、冲突与错误状态更新已打开文档和文件列表。 */
  const publish = async () => {
    if (disposed || sdk.signal.aborted) return;
    if (publishing) {
      again = true;
      return;
    }
    publishing = true;
    try {
      const documents = await sdk.editor.listDocuments();
      const alive = new Set<string>();
      const files = Object.entries(engine?.state?.files || {}).filter(
        ([, file]) => !file.deleted && !file.detached,
      );
      const conflicts = Object.entries(engine?.state?.conflicts || {});
      for (const document of documents) {
        const path = document.relativePath;
        if (!path) continue;
        const conflict = conflicts.find(([, record]) => record.path === path);
        const record = files.find(([, file]) => file.path === path);
        if (
          !conflict &&
          !record &&
          !engine.fileErrors.has(path) &&
          !engine.lastError &&
          engine.state?.pending?.path !== path &&
          engine.activePath !== path
        )
          continue;
        const id = `document.${(await sha256(`${document.id}:${path}`)).slice(0, 32)}`;
        alive.add(id);
        const resolved = engine.state?.resolutions?.[path];
        const error = engine.fileErrors.get(path) || engine.lastError;
        const busy = engine.activePath === path || (engine.running && !engine.activePath);
        const completed =
          record &&
          resolved?.fileId === record[0] &&
          resolved.rev === record[1].rev &&
          resolved.checksum === record[1].checksum;
        const text = busy
          ? '同步中…'
          : error
            ? '同步失败'
            : conflict
              ? '同步冲突'
              : completed
                ? '冲突解决完成'
                : '已同步';
        const tone = busy ? 'info' : error ? 'error' : conflict ? 'warning' : 'success';
        const item: StatusItem = {
          documentId: document.id,
          text,
          title: error || `${document.name} · ${text}`,
          icon: ICONS[tone],
          tone,
          busy,
          command: conflict ? 'sync.handle' : 'sync.now',
          args: { documentId: document.id, path },
        };
        const key = JSON.stringify(item);
        if (presentations.get(id) !== key) {
          await sdk.statusBar.set(id, item);
          presentations.set(id, key);
        }
        statusIds.add(id);
      }
      // Extra entry for the open cloud file: open its cloud revisions.
      const activeDocument = documents.find((entry) => entry.active);
      const activeRecord = activeDocument?.relativePath
        ? files.find(([, file]) => file.path === activeDocument.relativePath)
        : null;
      if (activeDocument?.relativePath && activeRecord) {
        // Sidebar list of cloud revisions; refresh when the file or the
        // cloud revision changes (throttled so polling stays cheap).
        const stamp = Date.now();
        const shouldFetch =
          !versionTarget ||
          versionTarget.path !== activeDocument.relativePath ||
          versionTarget.rev !== activeRecord[1].rev ||
          stamp - (versionTarget.fetchedAt || 0) > 3000;
        if (shouldFetch) {
          versionTarget = {
            fileId: activeRecord[0],
            path: activeDocument.relativePath,
            rev: activeRecord[1].rev,
            fetchedAt: stamp,
          };
          const fileId = activeRecord[0];
          const prefix = `/sync/file/${encodeURIComponent(fileId)}`;
          const list = await sdk.net
            .request<{ versions: Snapshot[] }>(`${prefix}/versions`)
            .catch(() => null);
          let versions: Snapshot[] = [];
          let emptyText = '暂无历史';
          if (list?.status === 200 && Array.isArray(list.data?.versions)) {
            versions = list.data.versions.filter((entry) => !entry.deleted);
          } else {
            // 旧服务没有历史接口，优先使用本地快照，最后尝试当前版本。
            const stored = await sdk.storage.get<Snapshot[]>(historyKey(fileId)).catch(() => null);
            if (Array.isArray(stored) && stored.length) {
              versions = stored.slice().reverse();
            } else {
              emptyText = !list ? '无法连接同步服务' : `云端历史不可用（HTTP ${list.status}）`;
              if (list?.status === 404) {
                const current = await sdk.net.request<Snapshot>(prefix).catch(() => null);
                if (current?.status === 200 && Number.isSafeInteger(current.data?.rev)) {
                  versions = [current.data];
                  emptyText = '暂无历史';
                }
              }
            }
          }
          const items: VersionItem[] = versions.map((entry) => ({
            id: `${fileId}:${entry.rev}`,
            rev: entry.rev,
            timestamp: toTimestamp(entry.updatedAt),
            bytes: entry.size,
            restored: Boolean(entry.restoredFrom),
            label: formatPluginTime(entry.updatedAt),
            meta: formatPluginBytes(entry.size),
          }));
          await sdk.versions
            .set({
              path: activeDocument.relativePath,
              title: '云端历史',
              emptyText,
              items,
            })
            .catch(() => {});
        }
      } else if (versionTarget) {
        const stale = versionTarget.path;
        versionTarget = null;
        await sdk.versions.remove(stale).catch(() => {});
      }
      for (const id of statusIds)
        if (!alive.has(id)) {
          await sdk.statusBar.remove(id);
          statusIds.delete(id);
          presentations.delete(id);
        }
      const failed = new Set([
        ...engine.fileErrors.keys(),
        ...(engine.lastError ? files.map(([, file]) => file.path) : []),
      ]);
      if (failed.size)
        await sdk.fileBadges.set('cloud-error', {
          paths: [...failed],
          svg: BADGES.error,
          title: '同步失败，等待重试',
        });
      else await sdk.fileBadges.remove('cloud-error');
      if (conflicts.length)
        await sdk.fileBadges.set('cloud-conflict', {
          paths: conflicts.map(([, record]) => record.path),
          svg: BADGES.warning,
          title: '同步冲突',
        });
      else await sdk.fileBadges.remove('cloud-conflict');
      await sdk.fileBadges.set('cloud-ok', {
        paths: files
          .filter(
            ([, file]) =>
              !failed.has(file.path) &&
              !conflicts.some(([, conflict]) => conflict.path === file.path),
          )
          .map(([, file]) => file.path),
        svg: BADGES.success,
        title: '已同步',
      });
    } finally {
      publishing = false;
      if (again) {
        again = false;
        schedule();
      }
    }
  };
  /** 合并短时间内的重复刷新，停用后不再创建定时器。 */
  const schedule = () => {
    if (scheduled || disposed || sdk.signal.aborted) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      void publish().catch((error) => {
        // 停用时 SDK 会拒绝尚未完成的请求，只有活动会话的异常需要上报。
        if (!disposed && !sdk.signal.aborted) console.error(error);
      });
    }, 32);
  };
  const engine = new IncrementalSync(sdk, schedule, {
    onSynced: recordSnapshot,
  });
  return {
    /** 停止旧引擎，取消尚未发送的状态更新。 */
    dispose() {
      disposed = true;
      engine.stop();
      clearTimeout(scheduled);
    },
    engine,
    publish,
    schedule,
    historyKey,
    /** 读取当前历史列表所属文件，供异步命令校验。 */
    get versionTarget() {
      return versionTarget;
    },
    /** 使当前列表的拉取时间过期并安排刷新。 */
    refreshVersions() {
      if (versionTarget) versionTarget.fetchedAt = 0;
      schedule();
    },
  };
}
