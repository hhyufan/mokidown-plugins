import { command, on, type VersionItem, type PluginDocument } from '@mokidown/sdk';
import { decodeDocument, sha256 } from './engine.mjs';
import { sync } from './session.mjs';

interface Snapshot {
  rev: number;
  updatedAt?: number | string;
  message?: string;
  deleted?: boolean;
  content?: string;
  checksum: string;
  compressed?: boolean;
  size: number;
}

interface Resolution {
  fileId: string;
  choice: 'local' | 'remote' | 'merged';
  remoteRev: number;
  document: Pick<PluginDocument, 'id' | 'checksum'>;
  draftContent?: string;
}

export const commands = [
  command('sync.now', '立即同步', ({ get }) => get(sync).engine.cycle()),
  on('versionRefresh', ({ get }) => get(sync).refreshVersions()),
  on('versionSelected', async ({ api: sdk, get }, payload) => {
    const { versionTarget, historyKey } = get(sync);
    if (!versionTarget || payload.rev === null || !Number.isSafeInteger(payload.rev)) return;
    if (payload.id !== `${versionTarget.fileId}:${payload.rev}`) return;
    const target = { ...versionTarget };
    const detail = await sdk.net
      .request<Snapshot>(`/sync/file/${encodeURIComponent(target.fileId)}/versions/${payload.rev}`)
      .catch(() => null);
    let content;
    if (
      detail?.status === 200 &&
      detail.data?.rev === payload.rev &&
      typeof detail.data.content === 'string'
    )
      content = await decodeDocument(detail.data);
    else {
      // Compatibility fallback contains the requested snapshot, never the head.
      const stored = await sdk.storage.get(historyKey(target.fileId)).catch(() => null);
      const cached = Array.isArray(stored)
        ? stored.find((entry) => entry.rev === payload.rev)
        : null;
      if (typeof cached?.content !== 'string' || (await sha256(cached.content)) !== cached.checksum)
        throw new Error('云端历史版本读取失败，请重试或升级服务端');
      content = cached.content;
    }
    if (sdk.signal.aborted || get(sync).versionTarget?.fileId !== target.fileId) return;
    const comparison = {
      path: target.path,
      content,
      label: `云端历史 rev ${payload.rev}`,
      actionLabel: '使用此版本',
      applyIcon: 'cloud-download',
      rev: payload.rev,
      timestamp: payload.timestamp ?? undefined,
    };
    await sdk.editor.showDiff(comparison);
  }),
  command<{ path?: string }>('sync.remote', '查看当前文件云端版本', async ({ api: sdk, get }, args) => {
    const { engine } = get(sync);
    const active = args?.path ? null : await sdk.editor.getActiveDocument().catch(() => null);
    const targetPath = args?.path || active?.path;
    if (!targetPath) return;
    const normalize = (value: string) => String(value || '').replace(/\\/g, '/');
    const record = Object.entries<{ path: string }>(engine.state?.files || {}).find(
      ([, file]) =>
        file.path &&
        (normalize(file.path) === normalize(targetPath) ||
          normalize(targetPath).endsWith('/' + normalize(file.path)) ||
          normalize(file.path).endsWith('/' + normalize(targetPath))),
    );
    if (!record) {
      await sdk.tasks
        .set('sync-remote', {
          title: '云端历史',
          status: '当前文件不是云文件',
          tone: 'info',
          command: 'sync.remote',
        })
        .catch(() => {});
      return;
    }
    const [fileId] = record;
    const list = await sdk.net
      .request<{ versions: Snapshot[] }>(`/sync/file/${encodeURIComponent(fileId)}/versions`)
      .catch(() => null);
    const versions = Array.isArray(list?.data?.versions) ? list.data.versions : [];
    const items: VersionItem[] = [];
    for (const version of versions.slice(0, 20)) {
      const detail = await sdk.net
        .request<Snapshot>(`/sync/file/${encodeURIComponent(fileId)}/versions/${version.rev}`)
        .catch(() => null);
      if (detail?.status !== 200 || typeof detail.data?.content !== 'string') continue;
      items.push({
        id: `${fileId}:${version.rev}`,
        rev: version.rev,
        label: `云端历史 rev ${version.rev}`,
        meta: new Date(version.updatedAt || Date.now()).toLocaleString(),
        content: await decodeDocument(detail.data),
        actionLabel: '使用此版本',
        applyIcon: 'cloud-download',
      });
    }
    await sdk.editor
      .showVersions({
        path: targetPath,
        title: `云端历史 · ${String(targetPath).split(/[\\/]/).pop()}`,
        items,
      })
      .catch(() => {});
  }),
  command<{ documentId?: string }>('sync.handle', '处理当前文件差异', async ({ api: sdk, get }, args) => {
    const { engine } = get(sync);
    if (!engine.state) return;
    const documents = await sdk.editor.listDocuments();
    const document = args?.documentId
      ? documents.find((entry) => entry.id === args.documentId)
      : documents.find((entry) => entry.active);
    if (!document?.relativePath || !document.path) return;
    const entry = Object.entries<{ path: string }>(engine.state.conflicts).find(
      ([, conflict]) => conflict.path === document.relativePath,
    );
    if (!entry) return;
    const response = await sdk.net.request<Snapshot>(`/sync/file/${encodeURIComponent(entry[0])}`);
    if (response.status !== 200)
      throw new Error(response.data.message || `HTTP ${response.status}`);
    const remote = response.data;
    const content = remote.deleted ? '' : await decodeDocument(remote);
    await sdk.editor.showDiff({
      path: document.path,
      content,
      label: `同步差异：${document.name}`,
      rev: remote.rev,
      actions: [
        {
          id: 'use.local',
          title: '使用本地',
          command: 'sync.resolve',
          args: { fileId: entry[0], choice: 'local', remoteRev: remote.rev },
        },
        {
          id: 'use.remote',
          title: '使用云端',
          command: 'sync.resolve',
          args: { fileId: entry[0], choice: 'remote', remoteRev: remote.rev },
        },
        {
          id: 'use.edits',
          title: '应用修改',
          command: 'sync.resolve',
          args: { fileId: entry[0], choice: 'merged', remoteRev: remote.rev },
        },
      ],
    });
  }),
  command<Resolution>('sync.resolve', '解决当前文件冲突', async ({ api: sdk, get }, args) => {
    const { engine, publish } = get(sync);
    if (!args?.document || !['local', 'remote', 'merged'].includes(args.choice))
      throw new Error('无效的冲突操作');
    // A cycle can be busy with a large pull; wait briefly, then preempt it.
    const deadline = Date.now() + 15000;
    while (engine.running && !sdk.signal.aborted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (sdk.signal.aborted) return;
    if (engine.running) engine.cancelCycle?.();
    const grace = Date.now() + 5000;
    while (engine.running && !sdk.signal.aborted && Date.now() < grace) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (sdk.signal.aborted) return;
    if (engine.running) throw new Error('Sync is still running');
    await engine.resolve(args.fileId, args.choice, {
      expectedHash: args.document.checksum,
      expectedRemoteRev: args.remoteRev,
      content: args.draftContent,
    });
    await sdk.editor.reloadDocument(args.document.id);
    await publish();
    return { resolved: true };
  }),
];
