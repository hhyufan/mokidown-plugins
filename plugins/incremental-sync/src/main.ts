import { plugin, on, type FeatureSetup } from '@mokidown/sdk';
import { sync } from './session.mjs';
import { commands } from './commands.js';

const start: FeatureSetup = async ({ get, onDispose, signal }) => {
  const { engine, publish } = get(sync);
  const timer = setInterval(() => void engine.cycle(), 20_000);
  onDispose(() => clearInterval(timer));
  await engine.cycle();
  if (!signal.aborted) await publish();
};

export default plugin(
  sync,
  commands,
  on('documentsChanged', ({ get }) => get(sync).schedule()),
  on('didSave', ({ get }) => get(sync).engine.cycle()),
  start,
);
