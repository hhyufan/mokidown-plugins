import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { verifyPluginPackage } from '../node_modules/@mokidown/sdk/shared/plugin-package.mjs';
import { mountTestPlugin } from '../plugins/novelaiv5-prompt/tests/host.mjs';

const catalog = JSON.parse(await readFile('catalog.json', 'utf8'));
for (const item of catalog) {
  test(item.id + ' matches the catalog', async () => {
    const url = new URL(item.url);
    assert.equal(url.origin, 'https://raw.githubusercontent.com');
    const name = item.id + '-' + item.version + '-' + item.sha256.slice(0, 16) + '.mokiplugin.json';
    assert.equal(url.pathname, '/hhyufan/mokidown-plugins/main/packages/' + name);
    const text = await readFile('packages/' + name, 'utf8');
    await verifyPluginPackage(text, item);
    assert.deepEqual(JSON.parse(text).permissions, item.permissions);
    await assert.rejects(verifyPluginPackage(text, { ...item, sha256: 'invalid' }));
  });
}

/** 读取目录当前指向的实际安装包，避免用测试项目自己的 SDK 重打包后掩盖错误。 */
async function published(id) {
  const item = catalog.find(entry => entry.id === id);
  return JSON.parse(await readFile('packages/' + new URL(item.url).pathname.split('/').at(-1), 'utf8'));
}

test('发布的绘制插件能注册使用宿主配色的语言规则', async t => {
  const host = await mountTestPlugin(t, await published('community.novelaiv5.prompt'), method =>
    method === 'configuration.get' ? { maxRatingLevel: 'G' } : true);
  const language = await host.waitFor('language.register');
  assert.ok(language.tokenRules.some(rule => rule.role));
});

test('sync registers its commands before a workspace is configured', async t => {
  const host = await mountTestPlugin(t, await published('mokidown.incremental-sync'), method => {
    if (method === 'context') return {};
    if (method === 'editor.listDocuments') return [];
    assert.notEqual(method, 'net.request');
    return true;
  });
  for (const id of ['sync.now', 'sync.remote', 'sync.handle', 'sync.resolve']) {
    assert.equal((await host.waitFor('command.register')).id, id);
  }
  await host.waitFor('context');
});
