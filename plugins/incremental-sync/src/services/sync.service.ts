import {
  Inject,
  Injectable,
  PLUGIN_API,
  type PluginApi,
  type OnModuleDestroy,
} from '@mokidown/sdk';
import { HistoryService } from './history.service.js';
import { createSession } from './session.js';

@Injectable()
export class SyncService implements OnModuleDestroy {
  readonly session: ReturnType<typeof createSession>;

  /** 一次激活只创建一个同步引擎，供同步命令和历史面板共享。 */
  constructor(
    @Inject(PLUGIN_API) readonly api: PluginApi,
    @Inject(HistoryService) history: HistoryService,
  ) {
    this.session = createSession(api, history);
  }

  /** 插件停用或初始化失败后，阻止旧会话继续同步及更新界面。 */
  onModuleDestroy() {
    this.session.dispose();
  }
}
