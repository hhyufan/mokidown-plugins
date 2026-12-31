import {
  Command,
  Controller,
  Inject,
  On,
  type PluginEvents,
  type VersionItem,
  type PluginDocument,
} from '@mokidown/sdk';
import { decodeDocument } from '../domain/engine.js';
import type { Snapshot } from '../domain/protocol.js';
import { HistoryService } from '../services/history.service.js';
import { SyncService } from '../services/sync.service.js';

interface Resolution {
  fileId: string;
  choice: 'local' | 'remote' | 'merged';
  remoteRev: number;
  document: Pick<PluginDocument, 'id' | 'checksum'>;
  draftContent?: string;
}

@Controller()
export class VersionController {
  /** 使用同步控制器已经启动的会话访问当前云端版本。 */
  constructor(
    @Inject(SyncService) private readonly sync: SyncService,
    @Inject(HistoryService) private readonly history: HistoryService,
  ) {}

  /** 按用户要求立即使版本列表缓存失效。 */
  @On('versionRefresh')
  refresh() {
    this.sync.session.refreshVersions();
  }

  /** 校验所选历史版本后显示差异，异步返回时跳过已切换的文件。 */
  @On('versionSelected')
  async select(payload: PluginEvents['versionSelected']) {
    const sdk = this.sync.api;
    const { versionTarget } = this.sync.session;
    if (!versionTarget || payload.rev === null || !Number.isSafeInteger(payload.rev)) return;
    if (payload.id !== `${versionTarget.fileId}:${payload.rev}`) return;
    const target = { ...versionTarget };
    const version = await this.history.read(target.fileId, payload.rev);
    if (version === null) throw new Error('云端历史版本读取失败，请重试或升级服务端');
    if (sdk.signal.aborted || this.sync.session.versionTarget?.fileId !== target.fileId ||
        this.sync.session.versionTarget.path !== target.path) return;
    const comparison = {
      path: target.path,
      ...version,
      label: `云端历史 rev ${payload.rev}`,
      actionLabel: '使用此版本',
      applyIcon: 'cloud-download',
      rev: payload.rev,
      timestamp: payload.timestamp ?? undefined,
    };
    await sdk.editor.showDiff(comparison);
  }

  /** 按当前文档或指定路径加载云端历史版本。 */
  @Command('sync.remote', '查看当前文件云端版本')
  async remote(args: { path?: string }) {
    const sdk = this.sync.api;
    const { engine } = this.sync.session;
    const documents = await sdk.editor.listDocuments();
    const requested = args?.path?.replaceAll('\\', '/');
    const active = documents.find((doc) => requested
      ? doc.path?.replaceAll('\\', '/') === requested || doc.relativePath === requested
      : doc.active);
    const targetPath = active?.relativePath;
    const record = Object.entries(engine.state?.files || {}).find(
      ([, file]) => !file.deleted && !file.detached && file.path === targetPath,
    );
    if (!record || !active || !targetPath) {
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
    const { versions } = await this.history.list(fileId);
    const items: VersionItem[] = [];
    for (const version of versions.slice(0, 20)) {
      if (sdk.signal.aborted) return;
      const snapshot = await this.history.read(fileId, version.rev);
      if (snapshot === null) continue;
      items.push({
        id: `${fileId}:${version.rev}`,
        rev: version.rev,
        label: `云端历史 rev ${version.rev}`,
        meta: new Date(version.updatedAt || Date.now()).toLocaleString(),
        ...snapshot,
        actionLabel: '使用此版本',
        applyIcon: 'cloud-download',
      });
    }
    await sdk.editor
      .showVersions({
        path: active.path || targetPath,
        title: `云端历史 · ${String(targetPath).split(/[\\/]/).pop()}`,
        items,
      })
      .catch(() => {});
  }

  /** 打开本地与远端的冲突对比，并提供保留或合并操作。 */
  @Command('sync.handle', '处理当前文件差异')
  async handle(args: { documentId?: string }) {
    const sdk = this.sync.api;
    const { engine } = this.sync.session;
    if (!engine.state) return;
    const documents = await sdk.editor.listDocuments();
    const document = args?.documentId
      ? documents.find((entry) => entry.id === args.documentId)
      : documents.find((entry) => entry.active);
    if (!document?.relativePath || !document.path) return;
    const entry = Object.entries(engine.state.conflicts).find(
      ([, conflict]) => conflict.path === document.relativePath,
    );
    if (!entry) return;
    const response = await sdk.net.request<Snapshot>(`/sync/file/${encodeURIComponent(entry[0])}`);
    if (response.status !== 200)
      throw new Error(response.data.message || `HTTP ${response.status}`);
    const remote = response.data;
    const content = remote.deleted ? '' : await decodeDocument(remote);
    const comparison = {
      path: document.path,
      originalName: remote.fileName?.split('/').pop(),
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
    };
    await sdk.editor.showDiff(comparison);
  }

  /** 等待在途同步结束后按指定基准版本应用冲突解决结果。 */
  @Command('sync.resolve', '解决当前文件冲突')
  async resolve(args: Resolution) {
    const sdk = this.sync.api;
    const { engine, publish } = this.sync.session;
    if (!args?.document || !['local', 'remote', 'merged'].includes(args.choice))
      throw new Error('无效的冲突操作');
    // A cycle can be busy with a large pull; wait briefly, then preempt it.
    const deadline = Date.now() + 15000;
    while (engine.running && !sdk.signal.aborted && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (sdk.signal.aborted) return;
    if (engine.running) engine.cancelCycle();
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
  }
}
