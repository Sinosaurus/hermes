// 文件职责：验证 Windows 下 npm 入口探测、tar 环境兼容与 CRLF 输出解析。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { findNpmCliJs, tarEnvironment } from '../src/lib/npm.js';
import { locatePackageJson, tarOutputLines } from '../src/lib/tarball.js';

test('tarEnvironment 在 Windows 追加 --force-local 且保留既有选项，其他平台原样返回', () => {
  const env = { PATH: 'C:\\node' };
  assert.equal(tarEnvironment(env, 'linux'), env);
  assert.equal(tarEnvironment(env, 'darwin'), env);
  assert.deepEqual(tarEnvironment(env, 'win32'), {
    PATH: 'C:\\node',
    TAR_OPTIONS: '--force-local',
  });
  assert.deepEqual(tarEnvironment({ TAR_OPTIONS: '-v' }, 'win32'), {
    TAR_OPTIONS: '-v --force-local',
  });
  const existing = { TAR_OPTIONS: '--force-local -v' };
  assert.equal(tarEnvironment(existing, 'win32'), existing);
});

test('findNpmCliJs 优先使用 npm_execpath 的 JS 入口，并在 Windows 自动探测 Node/APPDATA 下的 npm-cli.js', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offline-npm-win-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const touch = async (file: string) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '');
    return file;
  };
  const nodeDir = path.join(root, 'node');
  const nodeCli = await touch(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const execPath = path.join(nodeDir, 'node.exe');
  assert.equal(await findNpmCliJs({ platform: 'win32', env: {}, execPath }), nodeCli);
  const appData = path.join(root, 'appdata');
  const appDataCli = await touch(
    path.join(appData, 'npm', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  );
  assert.equal(
    await findNpmCliJs({
      platform: 'win32',
      env: { APPDATA: appData },
      execPath: path.join(root, 'other', 'node.exe'),
    }),
    appDataCli,
  );
  assert.equal(
    await findNpmCliJs({
      platform: 'win32',
      env: {},
      execPath: path.join(root, 'missing', 'node.exe'),
    }),
    undefined,
  );
  assert.equal(
    await findNpmCliJs({
      platform: 'linux',
      env: { npm_execpath: '/tmp/custom/npm-cli.js' },
      execPath,
    }),
    path.resolve('/tmp/custom/npm-cli.js'),
  );
  assert.equal(await findNpmCliJs({ platform: 'linux', env: {}, execPath }), undefined);
});

test('CRLF 换行的 tar 列表可定位 package.json，不因 Windows 文本输出误报', () => {
  const listing = tarOutputLines('package/\r\npackage/package.json\r\npackage/index.js\r\n');
  assert.deepEqual(listing, ['package/', 'package/package.json', 'package/index.js']);
  assert.equal(locatePackageJson(listing), 'package/package.json');
});
