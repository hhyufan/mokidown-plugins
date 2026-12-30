import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { verifyPluginPackage } from '../node_modules/@mokidown/sdk/shared/plugin-package.mjs';

const root = resolve(import.meta.dirname, '..');
const cli = resolve(root, 'node_modules/@mokidown/sdk/bin/tools.mjs');
const base = 'https://raw.githubusercontent.com/hhyufan/mokidown-plugins/main';
const catalog = [];
const checksums = [];
const checksum = (name, text) =>
  checksums.push(createHash('sha256').update(text).digest('hex') + '  ' + name);

for (const name of (await readdir(resolve(root, 'plugins'))).sort()) {
  const project = resolve(root, 'plugins', name);
  const meta = JSON.parse(await readFile(resolve(project, 'package.json'), 'utf8'));
  const output = execFileSync(process.execPath, [cli, 'build', project, resolve(root, 'packages')], { encoding: 'utf8' });
  const file = 'packages/' + basename(output.split(/\r?\n/)[0]);
  const text = await readFile(resolve(root, file), 'utf8');
  const { digest } = await verifyPluginPackage(text, { id: meta.name, version: meta.version });
  const { id, name: title, version, permissions, fileExtensions, description, descriptionZh, iconSvg, integrity } = JSON.parse(text);
  if (catalog.some(entry => entry.id === id)) throw new Error('Duplicate plugin ' + id);
  catalog.push({ id, name: title, version, url: base + '/' + file, sha256: digest,
    checksumMode: integrity.mode, permissions, fileExtensions, description, descriptionZh, iconSvg });
  checksum(file, text);
  console.log(file);
}
const json = JSON.stringify(catalog, null, 2) + '\n';
checksum('catalog.json', json);
await writeFile(resolve(root, 'catalog.json'), json);
await writeFile(resolve(root, 'SHA256SUMS'), checksums.join('\n') + '\n');
