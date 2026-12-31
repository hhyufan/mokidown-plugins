import { Controller, Inject, type OnModuleInit, type OnModuleDestroy } from '@mokidown/sdk';
import { SyncService } from '../services/sync.service.js';

@Controller()
export class PollingController implements OnModuleInit, OnModuleDestroy {
  private timer?: ReturnType<typeof setInterval>;

  /** 在命令和版本控制器完成注册后启动轮询，避免提前显示不可用的状态栏操作。 */
  constructor(@Inject(SyncService) private readonly sync: SyncService) {}

  /** 初次同步完成后发布状态，后续每二十秒轮询一次。 */
  async onModuleInit() {
    const { engine, publish } = this.sync.session;
    this.timer = setInterval(() => void engine.cycle(), 20_000);
    await engine.cycle();
    if (!this.sync.api.signal.aborted) await publish();
  }

  /** 卸载时先停掉轮询，再由服务释放引擎。 */
  onModuleDestroy() {
    clearInterval(this.timer);
  }
}
