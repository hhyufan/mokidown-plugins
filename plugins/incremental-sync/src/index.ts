import { Module, nestPlugin } from '@mokidown/sdk';
import { HistoryService } from './services/history.service.js';
import { SyncService } from './services/sync.service.js';
import { SyncController } from './controllers/sync.controller.js';
import { VersionController } from './controllers/version.controller.js';
import { PollingController } from './controllers/polling.controller.js';

@Module({
  providers: [HistoryService, SyncService],
  controllers: [SyncController, VersionController, PollingController],
})
class SyncModule {}

export default nestPlugin(SyncModule);
