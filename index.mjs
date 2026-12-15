import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { strict as assert } from 'node:assert';

const plugins = [];
for (const dir of (await readdir('plugins', { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
  if (!dir.isDirectory()) continue;
  const id = dir.name;
  assert.match(id, /^[a-z0-9][a-z0-9_-]{0,63}$/);
  assert.notEqual(id, 'chef-core');
  const read = (name) => readFile('plugins/' + id + '/' + name);
  const json = async (name) => JSON.parse(await read(name));
  const { name, version, main, type, yesChef } = await json('package.json');
  assert.equal(name, 'yes-chef-plugin-' + id);
  assert.match(version, /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/);
  assert.equal(type, 'module');
  assert.equal(main, 'index.js');
  assert.equal(yesChef.apiVersion, 1);
  assert.equal(yesChef.icon, 'icon.svg');
  const en = await json('package.nls.json');
  const ko = await json('package.nls.ko.json');
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
  function label(key) {
    assert.ok(en[key] && ko[key]);
    return { en: en[key], ko: ko[key] };
  }
  const files = {};
  for (const file of ['package.json', 'index.js', 'icon.svg', 'package.nls.json', 'package.nls.ko.json']) {
    files[file] = createHash('sha256').update(await read(file)).digest('hex');
  }
  plugins.push({
    id, version, apiVersion: yesChef.apiVersion,
    name: label('plugin.name'), description: label('plugin.description'),
    icon: (await read('icon.svg')).toString('base64'), files,
  });
}
await writeFile('index.json', JSON.stringify({ version: 1, plugins }, null, 2) + '\n');
