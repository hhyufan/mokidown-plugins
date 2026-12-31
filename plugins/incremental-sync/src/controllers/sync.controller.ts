import { Command, Controller, Inject, On } from '@mokidown/sdk';
import { SyncService } from '../services/sync.service.js';

@Controller()
export class SyncController {
  /** 复用模块创建的会话，定时任务与手动同步共享并发控制。 */
  constructor(@Inject(SyncService) private readonly sync: SyncService) {}

  /** 在文件切换后合并状态栏、文件徽章和版本列表的刷新请求。 */
  @On('documentsChanged')
  schedule() {
    this.sync.session.schedule();
  }

  /** 保存文档或手动执行命令时立即触发一次同步。 */
  @Command('sync.now', '立即同步')
  @On('didSave')
  cycle() {
    return this.sync.session.engine.cycle();
  }
}
