// 文件职责：通过注入适配器验证幂等导入、续跑、验收提升和条件回滚。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { command, fileHash, readArtifact, readJson, writeJson } from '../src/lib/index.js';
import {
  importBundle,
  planImport,
  publishBundle,
  promoteRun,
  rollbackRun,
} from '../src/core/publish.js';
import { resolvePublishTag } from '../src/core/publishing/promotion.js';
import { withHttpRegistries } from '../src/lib/security.js';
import { adapters } from '../src/core/publishing/context.js';
import { tagsFor } from '../src/core/publishing/registry.js';

const REGISTRY = 'https://registry.internal/npm/';
const READ_REGISTRY = 'https://registry.internal/group/';
const npmError = (code) =>
  Object.assign(new Error('authorization token=secret-test-token'), { npmCode: code });

async function fixture(
  t,
  {
    artifactKind = 'registry-original',
    resourceReview = 'reviewed',
    versions = ['1.0.0'],
    tags,
  } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'offline-npm-publish-test-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const bundle = path.join(root, 'bundle');
  const source = path.join(root, 'source');
  await mkdir(path.join(source, 'package'), { recursive: true });
  await mkdir(path.join(bundle, 'packages'), { recursive: true });
  await writeFile(path.join(source, 'package/index.js'), 'export default 42;\n');
  const pkgs = [],
    files = {};
  for (const version of versions) {
    const packageJson = { name: 'demo-package', version, scripts: { prepare: 'exit 99' } };
    await writeJson(path.join(source, 'package/package.json'), packageJson);
    const relative = `packages/demo-${version}.tgz`;
    const file = path.join(bundle, relative);
    await command('tar', ['-czf', file, '-C', source, 'package']);
    const sha256 = await fileHash(file);
    const integrity = `sha512-${await fileHash(file, 'sha512', 'base64')}`;
    pkgs.push({
      ...packageJson,
      id: `demo-${version.replaceAll('.', '-')}`,
      file: relative,
      size: (await stat(file)).size,
      sha256,
      artifactIntegrity: integrity,
      sourceIntegrity: integrity,
      artifactKind,
    });
    files[relative] = sha256;
  }
  const pkg = pkgs[0];
  const manifest = {
    schemaVersion: 1,
    status: 'complete',
    packages: pkgs,
    files,
    tagPlan: [{ name: pkg.name, set: tags ?? { latest: versions.at(-1) } }],
    resources: [],
    targets: [{ os: 'linux', cpu: 'x64', node: 'v24.21.0', abi: '137', libc: 'glibc' }],
    resourceReview: {
      status: resourceReview,
      evidence: ['Fixture reviewed: no external resources.'],
    },
  };
  await writeJson(path.join(bundle, 'manifest.json'), manifest);
  const manifestDigest = await fileHash(path.join(bundle, 'manifest.json'));
  await writeFile(
    path.join(bundle, 'checksums.sha256'),
    [...Object.keys(files), 'manifest.json']
      .sort()
      .map((file) => `${file === 'manifest.json' ? manifestDigest : files[file]}  ${file}`)
      .join('\n') + '\n',
  );
  return { root, bundle, pkg, pkgs, manifest, manifestDigest, runDir: path.join(root, 'run') };
}

function registryAdapter(endpoint = REGISTRY) {
  const packages = new Map();
  const calls = { publish: [], pack: [], tag: [] };
  const hooks = {};
  const get = (name) => {
    if (!packages.has(name)) packages.set(name, { versions: new Map(), tags: {} });
    return packages.get(name);
  };
  const seed = (pkg, tags = {}) => {
    const item = get(pkg.name);
    const tarball = new URL(`${encodeURIComponent(pkg.name)}/-/${pkg.version}.tgz`, endpoint).href;
    item.versions.set(pkg.version, {
      packageJson: { name: pkg.name, version: pkg.version },
      sha256: pkg.sha256 ?? 'old-version',
      size: pkg.size ?? 0,
      tarball,
    });
    Object.assign(item.tags, tags);
    return item;
  };
  const split = (spec) => ({
    name: spec.slice(0, spec.lastIndexOf('@')),
    version: spec.slice(spec.lastIndexOf('@') + 1),
  });
  const adapter = {
    async npmJson(args, options) {
      assert.equal(options.registry, endpoint);
      hooks.query?.(args);
      assert.equal(args[0], 'view');
      const { name, version } = split(args[1]);
      const item = packages.get(name);
      if (!item || !item.versions.has(version)) throw npmError('E404');
      assert.equal(args[2], 'dist');
      return { tarball: item.versions.get(version).tarball };
    },
    async packArtifact(url, destination, options) {
      assert.equal(options.registry, endpoint);
      calls.pack.push(url);
      hooks.pack?.(url);
      for (const item of packages.values()) {
        for (const artifact of item.versions.values())
          if (artifact.tarball === url) return artifact;
      }
      throw npmError('E404');
    },
    async npmCommand(args, options) {
      assert.equal(options.registry, endpoint);
      if (args[0] === 'publish') {
        assert.ok(args.includes('--ignore-scripts'));
        assert.ok(args.includes('--provenance=false'));
        const pkg = (await readArtifact(args[1])).packageJson;
        calls.publish.push(`${pkg.name}@${pkg.version}`);
        hooks.beforePublish?.(pkg);
        assert.ok(
          !get(pkg.name).versions.has(pkg.version),
          'must not publish an existing immutable version',
        );
        seed(
          { ...pkg, sha256: await fileHash(args[1]), size: (await stat(args[1])).size },
          { [args[args.indexOf('--tag') + 1]]: pkg.version },
        );
        hooks.afterPublish?.(pkg);
        return '{}';
      }
      assert.equal(args[0], 'dist-tag');
      if (args[1] === 'ls') {
        hooks.query?.(args);
        const item = packages.get(args[2]);
        if (!item || !item.versions.size) throw npmError('E404');
        if (!Object.keys(item.tags).length)
          throw new Error(`npm failed: npm error No dist-tags found for ${args[2]}\n`);
        return Object.entries(item.tags)
          .map(([tag, version]) => `${tag}: ${version}`)
          .sort()
          .join('\n');
      }
      const { name, version } =
        args[1] === 'add' ? split(args[2]) : { name: args[2], version: null };
      const tag = args[3];
      calls.tag.push({ name, version, tag });
      hooks.beforeTag?.({ name, version, tag });
      if (version === null) delete get(name).tags[tag];
      else {
        assert.ok(get(name).versions.has(version));
        get(name).tags[tag] = version;
      }
      hooks.afterTag?.({ name, version, tag });
      return '{}';
    },
  };
  return { adapter, packages, get, seed, calls, hooks };
}

async function acceptanceFile(f, overrides = {}) {
  const file = path.join(f.root, 'acceptance.json');
  await writeJson(file, {
    status: 'passed',
    manifestDigest: f.manifestDigest,
    writeRegistry: REGISTRY,
    readRegistry: READ_REGISTRY,
    targets: f.manifest.targets,
    resourceReview: 'reviewed',
    evidence: ['Isolated client install and application smoke test passed.'],
    ...overrides,
  });
  return file;
}

const options = (f, remote, extra = {}) => ({
  registry: REGISTRY,
  readRegistry: READ_REGISTRY,
  runDir: f.runDir,
  adapter: remote.adapter,
  ...extra,
});

test('包级 tag 查询解析真实 npm 文本，支持仅有预发布 tag 的包', async () => {
  const api = adapters(
    {
      adapter: {
        async npmCommand(args, options) {
          assert.deepEqual(args, [
            'dist-tag',
            'ls',
            'demo-package',
            '--json',
            '--loglevel=error',
            '--color=false',
          ]);
          assert.equal(options.registry, REGISTRY);
          return 'beta: 2.0.0-beta.1\r\nstable: 1.0.0\r\n';
        },
      },
    },
    'plan',
  );
  assert.deepEqual(await tagsFor(api, 'demo-package', REGISTRY), {
    beta: '2.0.0-beta.1',
    stable: '1.0.0',
  });
});

test('tag 查询拒绝畸形、重复及非法行，跳过单个非法 tag 或版本并保留其余', async () => {
  for (const output of [
    '',
    'latest 1.0.0',
    'latest: 1.0.0\nlatest: 2.0.0',
    ' latest: 1.0.0\n',
    'latest: 1.0.0 \n',
  ]) {
    const api = adapters({ adapter: { npmCommand: async () => output } }, 'plan');
    await assert.rejects(tagsFor(api, 'demo-package', REGISTRY), /Invalid dist-tag snapshot/);
  }
  const mixed = adapters(
    {
      adapter: {
        npmCommand: async () =>
          'release/3.5.1: 1.0.0\nv1: 1.0.0\nlatest: not-a-version\nstable: 1.0.0\n',
      },
    },
    'plan',
  );
  assert.deepEqual(await tagsFor(mixed, 'demo-package', REGISTRY), { stable: '1.0.0' });
});

test('registry 上单个非法 dist-tag 不阻断整次 plan/import', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed({ ...f.pkg, version: '0.9.0' }, { latest: '0.9.0', 'release/3.5.1': '0.9.0' });
  const plan = await planImport(f.bundle, options(f, remote));
  assert.equal(plan.packages[0].action, 'publish');
  const imported = await importBundle(f.bundle, options(f, remote));
  assert.equal(imported.phase, 'versions-ready');
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.9.0');
});

test('plan 汇总全部同版本字节冲突，import --reuse-existing 复用并记录远端差异', async (t) => {
  const f = await fixture(t, { versions: ['1.0.0', '2.0.0'] });
  const remote = registryAdapter();
  for (const pkg of f.pkgs) remote.seed({ ...pkg, sha256: 'different-bytes' });
  await assert.rejects(
    planImport(f.bundle, options(f, remote)),
    /Artifact conflict for 2 packages: demo-package@1\.0\.0, demo-package@2\.0\.0/,
  );
  const runDir = path.join(f.root, 'run-reuse');
  await assert.rejects(
    importBundle(f.bundle, { ...options(f, remote), runDir }),
    /Artifact conflict for 2 packages: demo-package@1\.0\.0, demo-package@2\.0\.0/,
  );
  const plan = await planImport(f.bundle, options(f, remote, { reuseExisting: true }));
  assert.ok(
    plan.packages.every(
      (pkg) =>
        pkg.action === 'reuse' && pkg.sha256Mismatch && pkg.remoteSha256 === 'different-bytes',
    ),
  );
  const imported = await importBundle(
    f.bundle,
    options(f, remote, { reuseExisting: true, runDir }),
  );
  assert.equal(imported.phase, 'versions-ready');
  assert.equal(remote.calls.publish.length, 0);
  assert.ok(
    Object.values(imported.versions).every(
      (version) => version.sha256Mismatch && version.remoteSha256 === 'different-bytes',
    ),
  );
});

test('tag 查询只将 E404 或当前包的明确空 tag 错误视为空快照', async () => {
  for (const error of [
    npmError('E404'),
    new Error('No dist-tags found for demo-package'),
    new Error('node failed: npm error No dist-tags found for demo-package\nnpm error Log file'),
  ]) {
    const api = adapters(
      {
        adapter: {
          npmCommand: async () => {
            throw error;
          },
        },
      },
      'plan',
    );
    assert.deepEqual(await tagsFor(api, 'demo-package', REGISTRY), {});
  }
  for (const error of [
    ...['E401', 'E403', 'E500'].map((code) =>
      Object.assign(new Error('No dist-tags found for demo-package'), { npmCode: code }),
    ),
    new Error('No dist-tags found for other-package'),
    new Error('No dist-tags found for demo-package (request failed)'),
    new Error('Command timed out'),
  ]) {
    const api = adapters(
      {
        adapter: {
          npmCommand: async () => {
            throw error;
          },
        },
      },
      'plan',
    );
    await assert.rejects(tagsFor(api, 'demo-package', REGISTRY), /Registry query failed/);
  }
});

test('import freezes original tags, uses a temporary tag and retries without republishing identical bytes', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed({ name: f.pkg.name, version: '0.9.0' }, { latest: '0.9.0' });
  const plan = await planImport(f.bundle, options(f, remote));
  assert.equal(plan.packages[0].action, 'publish');
  assert.equal(plan.readRegistry, READ_REGISTRY);
  const first = await importBundle(f.bundle, options(f, remote));
  const identityBytes = await readFile(path.join(f.runDir, 'identity.json'));
  assert.equal(first.phase, 'versions-ready');
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.9.0');
  assert.equal(remote.get(f.pkg.name).tags[first.temporaryTag], '1.0.0');
  const repeated = await importBundle(f.bundle, options(f, remote));
  assert.equal(repeated.phase, 'versions-ready');
  assert.equal(remote.calls.publish.length, 1);
  assert.deepEqual(await readFile(path.join(f.runDir, 'identity.json')), identityBytes);
  assert.equal((await planImport(f.bundle, options(f, remote))).packages[0].action, 'reuse');
  await assert.rejects(
    importBundle(f.bundle, options(f, remote, { readRegistry: REGISTRY })),
    /same bundle, write\/read registry/,
  );
});

test('read endpoint defaults to normalized write endpoint', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  const plan = await planImport(f.bundle, {
    registry: REGISTRY.slice(0, -1),
    adapter: remote.adapter,
  });
  assert.equal(plan.readRegistry, REGISTRY);
});

test('existing immutable version with different bytes is rejected before publishing', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed({ ...f.pkg, sha256: 'different-bytes' });
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Artifact conflict/);
  assert.equal(remote.calls.publish.length, 0);
});

test('only E404 means missing; authentication failure does not publish or expose credentials', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.hooks.query = () => {
    throw npmError('E401');
  };
  await assert.rejects(
    planImport(f.bundle, options(f, remote)),
    (error) =>
      /Registry query failed.*E401/.test(error.message) &&
      !error.message.includes('secret-test-token'),
  );
  assert.equal(remote.calls.publish.length, 0);
});

test('预检失败后可使用同一空 run 目录重新导入', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.hooks.query = () => {
    throw npmError('E401');
  };
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Registry query failed.*E401/);
  assert.deepEqual(await readdir(f.runDir), []);
  assert.equal(remote.calls.publish.length, 0);
  delete remote.hooks.query;
  assert.equal((await importBundle(f.bundle, options(f, remote))).phase, 'versions-ready');
  assert.equal(remote.calls.publish.length, 1);
});

test('非空且状态不完整的 run 目录不能被重新初始化', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  for (const name of ['identity.json', 'state.json', 'notes.txt']) {
    const runDir = path.join(f.root, name.replace('.', '-'));
    await mkdir(runDir);
    const file = path.join(runDir, name);
    await writeFile(file, '{}');
    await assert.rejects(
      importBundle(f.bundle, options(f, remote, { runDir })),
      /no complete original identity\/state/,
    );
    assert.equal(await readFile(file, 'utf8'), '{}');
    assert.deepEqual(await readdir(runDir), [name]);
  }
  assert.equal(remote.calls.publish.length, 0);
});

test('target artifact metadata cannot fetch from an external origin', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  const item = remote.seed(f.pkg);
  item.versions.get(f.pkg.version).tarball = 'https://external.example/demo.tgz';
  await assert.rejects(planImport(f.bundle, options(f, remote)), /target registry origin/);
  assert.equal(remote.calls.pack.length, 0);
});

test('publish success with a lost response is reconciled through remote byte verification', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.hooks.afterPublish = () => {
    throw npmError('ETIMEDOUT');
  };
  assert.equal((await importBundle(f.bundle, options(f, remote))).phase, 'versions-ready');
  assert.equal(remote.calls.publish.length, 1);
});

test('multiple versions share an owned temporary tag without requiring latest to exist', async (t) => {
  const f = await fixture(t, { versions: ['1.0.0', '2.0.0'] });
  const remote = registryAdapter();
  remote.seed({ name: f.pkg.name, version: '0.9.0' }, { stable: '0.9.0' });
  const imported = await importBundle(f.bundle, options(f, remote));
  assert.deepEqual(imported.temporaryTags[f.pkg.name].versions, ['1.0.0', '2.0.0']);
  assert.equal(remote.get(f.pkg.name).tags[imported.temporaryTag], '2.0.0');
  assert.ok(!Object.hasOwn(remote.get(f.pkg.name).tags, 'latest'));
  assert.deepEqual((await readJson(path.join(f.runDir, 'identity.json'))).tagSnapshot[f.pkg.name], {
    stable: '0.9.0',
  });
  await importBundle(f.bundle, options(f, remote));
  assert.equal(remote.calls.publish.length, 2);
  await promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: await acceptanceFile(f) });
  assert.deepEqual(remote.get(f.pkg.name).tags, { stable: '0.9.0', latest: '2.0.0' });
  await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.deepEqual(remote.get(f.pkg.name).tags, { stable: '0.9.0' });
  assert.ok(f.pkgs.every((pkg) => remote.get(pkg.name).versions.has(pkg.version)));
});

test('failed import resumes using its original snapshot, including tags changed afterwards', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed({ name: f.pkg.name, version: '0.9.0' }, { latest: '0.9.0' });
  remote.hooks.beforePublish = () => {
    throw npmError('E403');
  };
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Publishing failed.*E403/);
  const identityBytes = await readFile(path.join(f.runDir, 'identity.json'));
  remote.seed({ name: f.pkg.name, version: '0.8.0' }, { latest: '0.8.0' });
  delete remote.hooks.beforePublish;
  await importBundle(f.bundle, options(f, remote));
  assert.deepEqual(await readFile(path.join(f.runDir, 'identity.json')), identityBytes);
  await assert.rejects(
    promoteRun(f.runDir, {
      adapter: remote.adapter,
      acceptanceFile: await acceptanceFile(f),
      overwriteTags: true,
    }),
    /Tag changed outside this run/,
  );
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.8.0');
});

test('promotion binds acceptance to both endpoints, targets, digest and resource review', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  await importBundle(f.bundle, options(f, remote));
  for (const [override, expected] of [
    [{ status: 'failed' }, /status must be "passed"/],
    [{ readRegistry: REGISTRY }, /readRegistry/],
    [{ writeRegistry: READ_REGISTRY }, /writeRegistry/],
    [{ writeRegistry: 'http://registry.example' }, /writeRegistry/],
    [{ manifestDigest: 'wrong' }, /manifestDigest/],
    [{ targets: [{ os: 'darwin' }] }, /targets/],
    [{ evidence: [] }, /evidence/],
    [{ evidence: [''] }, /evidence/],
    [{ resourceReview: 'pending' }, /resourceReview/],
  ]) {
    await assert.rejects(
      promoteRun(f.runDir, {
        adapter: remote.adapter,
        acceptanceFile: await acceptanceFile(f, override),
      }),
      expected,
    );
  }
  assert.equal(remote.calls.tag.length, 0);
});

test('promote --dry-run 只读预览覆盖冲突与变更，正式 promote 汇总全部冲突', async (t) => {
  const f = await fixture(t, { tags: { latest: '1.0.0', stable: '1.0.0' } });
  const remote = registryAdapter();
  remote.seed({ name: f.pkg.name, version: '0.9.0' }, { latest: '0.9.0', stable: '0.8.0' });
  await importBundle(f.bundle, options(f, remote));
  const stateBefore = await readFile(path.join(f.runDir, 'state.json'));
  const tagsBefore = { ...remote.get(f.pkg.name).tags };
  const tagCallsBefore = remote.calls.tag.length;
  const preview = await promoteRun(f.runDir, { adapter: remote.adapter, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.tagChanges.length, 2);
  assert.deepEqual(preview.overwriteConflicts, [
    'demo-package:latest (0.9.0 -> 1.0.0)',
    'demo-package:stable (0.8.0 -> 1.0.0)',
  ]);
  assert.deepEqual(preview.externalConflicts, []);
  assert.ok(preview.tagChanges.every((change) => change.requiresOverwrite));
  assert.deepEqual(remote.get(f.pkg.name).tags, tagsBefore);
  assert.equal(remote.calls.tag.length, tagCallsBefore);
  assert.deepEqual(await readFile(path.join(f.runDir, 'state.json')), stateBefore);
  await assert.rejects(
    promoteRun(f.runDir, {
      adapter: remote.adapter,
      acceptanceFile: await acceptanceFile(f),
    }),
    /Existing tag requires --overwrite-tags: demo-package:latest .*demo-package:stable/,
  );
});

test('promote --dry-run 报告外部修改的 tag，正式 promote 拒绝并列出外部冲突', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed(f.pkg, { latest: '0.9.0' });
  await importBundle(f.bundle, options(f, remote));
  remote.seed({ name: f.pkg.name, version: '0.8.0' }, { latest: '0.8.0' });
  const preview = await promoteRun(f.runDir, { adapter: remote.adapter, dryRun: true });
  assert.deepEqual(preview.externalConflicts, [
    'demo-package:latest (expected 0.9.0, found 0.8.0)',
  ]);
  assert.deepEqual(preview.tagChanges, []);
  await assert.rejects(
    promoteRun(f.runDir, {
      adapter: remote.adapter,
      acceptanceFile: await acceptanceFile(f),
    }),
    /Tag changed outside this run: demo-package:latest/,
  );
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.8.0');
});

test('formal tag overwrite requires a gate; successful promotion cleans its temporary tag and rollback retains versions', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed({ name: f.pkg.name, version: '0.9.0' }, { latest: '0.9.0' });
  const imported = await importBundle(f.bundle, options(f, remote));
  const accepted = await acceptanceFile(f);
  await assert.rejects(
    promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: accepted }),
    /requires --overwrite-tags/,
  );
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.9.0');
  const promoted = await promoteRun(f.runDir, {
    adapter: remote.adapter,
    acceptanceFile: accepted,
    overwriteTags: true,
  });
  assert.equal(promoted.phase, 'promoted');
  assert.equal(remote.get(f.pkg.name).tags.latest, '1.0.0');
  assert.ok(!Object.hasOwn(remote.get(f.pkg.name).tags, imported.temporaryTag));
  const rolledBack = await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(rolledBack.phase, 'rolled-back');
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.9.0');
  assert.ok(remote.get(f.pkg.name).versions.has('1.0.0'));
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Rollback run is closed/);
  assert.equal((await rollbackRun(f.runDir, { adapter: remote.adapter })).phase, 'rolled-back');
});

test('rollback refuses to overwrite external changes and blocks re-import until rollback finishes', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  await importBundle(f.bundle, options(f, remote));
  await promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: await acceptanceFile(f) });
  remote.seed({ name: f.pkg.name, version: '2.0.0' }, { latest: '2.0.0' });
  const result = await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(result.phase, 'rollback-pending');
  assert.deepEqual(result.rollbackPending, [`${f.pkg.name}:latest`]);
  assert.equal(remote.get(f.pkg.name).tags.latest, '2.0.0');
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Rollback run is closed/);
  remote.get(f.pkg.name).tags.latest = '1.0.0';
  assert.equal((await rollbackRun(f.runDir, { adapter: remote.adapter })).phase, 'rolled-back');
  assert.ok(!Object.hasOwn(remote.get(f.pkg.name).tags, 'latest'));
});

test('interrupted promotion reconciles a persisted intent and preserves the original snapshot', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  remote.seed({ name: f.pkg.name, version: '0.9.0' }, { latest: '0.9.0' });
  await importBundle(f.bundle, options(f, remote));
  const identityBytes = await readFile(path.join(f.runDir, 'identity.json'));
  const state = await readJson(path.join(f.runDir, 'state.json'));
  state.phase = 'promoting';
  state.tagIntents = [
    { name: f.pkg.name, tag: 'latest', before: '0.9.0', after: '1.0.0', status: 'pending' },
  ];
  await writeJson(path.join(f.runDir, 'state.json'), state);
  remote.get(f.pkg.name).tags.latest = '1.0.0';
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Promotion was interrupted/);
  assert.equal(
    (
      await promoteRun(f.runDir, {
        adapter: remote.adapter,
        acceptanceFile: await acceptanceFile(f),
        overwriteTags: true,
      })
    ).phase,
    'promoted',
  );
  assert.deepEqual(await readFile(path.join(f.runDir, 'identity.json')), identityBytes);
  await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(remote.get(f.pkg.name).tags.latest, '0.9.0');
});

test('a lost tag-write response rolls back only this run and can be retried', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  const imported = await importBundle(f.bundle, options(f, remote));
  const accepted = await acceptanceFile(f);
  remote.hooks.afterTag = ({ tag, version }) => {
    if (tag === 'latest' && version !== null) {
      delete remote.hooks.afterTag;
      throw npmError('ETIMEDOUT');
    }
  };
  await assert.rejects(
    promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: accepted }),
    /Tag write failed.*ETIMEDOUT/,
  );
  const failed = await readJson(path.join(f.runDir, 'state.json'));
  assert.equal(failed.phase, 'promotion-failed');
  assert.equal(failed.tagIntents[0].status, 'reverted');
  assert.ok(!Object.hasOwn(remote.get(f.pkg.name).tags, 'latest'));
  assert.equal(remote.get(f.pkg.name).tags[imported.temporaryTag], '1.0.0');
  assert.equal(
    (await promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: accepted })).phase,
    'promoted',
  );
  assert.equal(remote.get(f.pkg.name).tags.latest, '1.0.0');
});

test('temporary tag cleanup checks version ownership before deletion', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  const imported = await importBundle(f.bundle, options(f, remote));
  remote.seed({ name: f.pkg.name, version: '2.0.0' }, { [imported.temporaryTag]: '2.0.0' });
  const result = await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(result.phase, 'rollback-pending');
  assert.deepEqual(result.cleanupPending, [f.pkg.name]);
  assert.equal(remote.get(f.pkg.name).tags[imported.temporaryTag], '2.0.0');
  assert.equal(remote.calls.tag.length, 0);
  remote.get(f.pkg.name).tags[imported.temporaryTag] = '1.0.0';
  assert.equal((await rollbackRun(f.runDir, { adapter: remote.adapter })).phase, 'rolled-back');
});

test('rollback 在首个版本删除后仍能清理同包其他版本上的所属临时 tag', async (t) => {
  const f = await fixture(t, { versions: ['1.0.0', '2.0.0'] });
  const remote = registryAdapter();
  const imported = await importBundle(f.bundle, options(f, remote));
  remote.get(f.pkg.name).versions.delete('1.0.0');
  const rolledBack = await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(rolledBack.phase, 'rolled-back');
  assert.deepEqual(rolledBack.cleanupPending, []);
  assert.ok(!Object.hasOwn(remote.get(f.pkg.name).tags, imported.temporaryTag));
  assert.ok(remote.get(f.pkg.name).versions.has('2.0.0'));
});

test('rollback 将整包不存在视为临时 tag 已清理，查询权限失败则保留待处理项', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  const imported = await importBundle(f.bundle, options(f, remote));
  remote.hooks.query = (args) => {
    if (args[0] === 'dist-tag') throw npmError('E403');
  };
  const pending = await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(pending.phase, 'rollback-pending');
  assert.deepEqual(pending.cleanupPending, [f.pkg.name]);
  assert.equal(remote.get(f.pkg.name).tags[imported.temporaryTag], '1.0.0');
  delete remote.hooks.query;
  remote.packages.delete(f.pkg.name);
  const rolledBack = await rollbackRun(f.runDir, { adapter: remote.adapter });
  assert.equal(rolledBack.phase, 'rolled-back');
  assert.deepEqual(rolledBack.cleanupPending, []);
});

test('modified identity or original snapshot is rejected before any remote write', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  await importBundle(f.bundle, options(f, remote));
  const file = path.join(f.runDir, 'identity.json');
  const identity = await readJson(file);
  identity.tagSnapshot[f.pkg.name].latest = '2.0.0';
  await writeJson(file, identity);
  await assert.rejects(
    rollbackRun(f.runDir, { adapter: remote.adapter }),
    /original tag snapshot changed/,
  );
  assert.equal(remote.calls.tag.length, 0);
});

test('promoted runs validate existing bytes and never recreate a deleted version or undo externally changed tags', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  await importBundle(f.bundle, options(f, remote));
  const accepted = await acceptanceFile(f);
  await promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: accepted });
  assert.equal((await importBundle(f.bundle, options(f, remote))).phase, 'promoted');
  assert.equal(
    (await promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: accepted })).phase,
    'promoted',
  );
  remote.seed({ name: f.pkg.name, version: '2.0.0' }, { latest: '2.0.0' });
  await assert.rejects(
    promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: accepted }),
    /Promoted tags changed outside this run/,
  );
  assert.equal(remote.get(f.pkg.name).tags.latest, '2.0.0');
  remote.get(f.pkg.name).versions.delete('1.0.0');
  await assert.rejects(importBundle(f.bundle, options(f, remote)), /Required version is missing/);
  assert.equal(remote.calls.publish.length, 1);
  assert.equal((await readJson(path.join(f.runDir, 'state.json'))).phase, 'promoted');
});

test('repacked artifacts require explicit recovery mode and run paths cannot be inside the bundle', async (t) => {
  const f = await fixture(t, { artifactKind: 'installed-repack' });
  const remote = registryAdapter();
  await assert.rejects(planImport(f.bundle, options(f, remote)), /require --recovery/);
  await assert.rejects(
    importBundle(
      f.bundle,
      options(f, remote, { recovery: true, runDir: path.join(f.bundle, '..run') }),
    ),
    /outside the frozen bundle/,
  );
  const alias = path.join(f.root, 'bundle-alias');
  await symlink(f.bundle, alias);
  await assert.rejects(
    importBundle(
      f.bundle,
      options(f, remote, { recovery: true, runDir: path.join(alias, 'nested', 'run') }),
    ),
    /outside the frozen bundle/,
  );
  assert.equal(
    (await importBundle(f.bundle, options(f, remote, { recovery: true }))).phase,
    'versions-ready',
  );
});

test('promotion rejects a bundle whose resource audit is still pending', async (t) => {
  const f = await fixture(t, { resourceReview: 'pending' });
  const remote = registryAdapter();
  await importBundle(f.bundle, options(f, remote));
  await assert.rejects(
    promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: await acceptanceFile(f) }),
    /completed resource review/,
  );
});

test('plan and import report progress and per-call upload/reuse/download byte statistics', async (t) => {
  const f = await fixture(t, { versions: ['1.0.0', '2.0.0'] });
  const remote = registryAdapter();
  remote.seed(f.pkgs[1]);
  const events = [];
  const tracked = options(f, remote, { onProgress: (event) => events.push(event) });
  const plan = await planImport(f.bundle, tracked);
  assert.deepEqual(plan.stats, {
    total: 2,
    uploaded: 0,
    reused: 1,
    downloaded: 1,
    downloadBytes: f.pkgs[1].size,
    uploadBytes: 0,
  });
  assert.equal(events[0].completed, 0);
  assert.equal(events.at(-1).completed, 2);
  events.length = 0;
  remote.hooks.pack = () => {
    const event = events.at(-1);
    assert.equal(event.name, f.pkg.name);
    assert.ok(['1.0.0', '2.0.0'].includes(event.version));
    assert.ok(event.completed < event.total);
  };
  remote.hooks.beforePublish = () => assert.equal(events.at(-1).completed, 0);
  remote.hooks.afterPublish = () => {
    throw npmError('ETIMEDOUT');
  };
  const imported = await importBundle(f.bundle, tracked);
  assert.deepEqual(imported.stats, {
    total: 2,
    uploaded: 1,
    reused: 1,
    downloaded: 3,
    downloadBytes: f.pkgs[0].size + f.pkgs[1].size * 2,
    uploadBytes: f.pkgs[0].size,
  });
  assert.deepEqual(
    events
      .filter((event) => event.phase === 'import' && event.completed > 0)
      .map((event) => event.completed)
      .filter((value, index, values) => !index || value !== values[index - 1]),
    [1, 2],
  );
  assert.equal(events.at(-1).completed, 2);
  assert.equal(events.at(-1).uploaded, 1);
  assert.ok(
    events.every(
      (event) =>
        !JSON.stringify(event).includes('https://') &&
        !JSON.stringify(event).includes('secret-test-token'),
    ),
  );
  assert.equal((await readJson(path.join(f.runDir, 'state.json'))).stats, undefined);
  const repeated = await importBundle(f.bundle, tracked);
  assert.deepEqual(repeated.stats, {
    total: 2,
    uploaded: 0,
    reused: 2,
    downloaded: 2,
    downloadBytes: f.pkgs[0].size + f.pkgs[1].size,
    uploadBytes: 0,
  });
});

test('promote and rollback report verification and tag progress without counting tag writes as package uploads', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  await importBundle(f.bundle, options(f, remote));
  const events = [];
  const tracked = { adapter: remote.adapter, onProgress: (event) => events.push(event) };
  const promoted = await promoteRun(f.runDir, {
    ...tracked,
    acceptanceFile: await acceptanceFile(f),
  });
  assert.deepEqual(promoted.stats, {
    total: 1,
    uploaded: 0,
    reused: 1,
    downloaded: 1,
    downloadBytes: f.pkg.size,
    uploadBytes: 0,
  });
  for (const phase of ['promote', 'promote-tags', 'cleanup']) {
    assert.ok(events.some((event) => event.phase === phase && event.completed === 0));
    assert.ok(events.some((event) => event.phase === phase && event.completed === 1));
  }
  events.length = 0;
  const rolledBack = await rollbackRun(f.runDir, tracked);
  assert.deepEqual(rolledBack.stats, {
    total: 1,
    uploaded: 0,
    reused: 0,
    downloaded: 0,
    downloadBytes: 0,
    uploadBytes: 0,
  });
  assert.ok(events.some((event) => event.phase === 'rollback' && event.completed === 1));
  assert.ok(events.some((event) => event.phase === 'cleanup' && event.completed === 1));
});

test('remote artifact byte accounting falls back to file size when an adapter omits size', async (t) => {
  const f = await fixture(t);
  const remote = registryAdapter();
  const artifact = remote.seed(f.pkg).versions.get(f.pkg.version);
  delete artifact.size;
  artifact.file = path.join(f.bundle, f.pkg.file);
  const planned = await planImport(f.bundle, options(f, remote));
  assert.equal(planned.stats.downloadBytes, f.pkg.size);
});

test('HTTP plan/import/promote/rollback require renewed endpoint permission', async (t) => {
  const f = await fixture(t);
  const endpoint = 'http://registry.npmjs.org/npm/';
  const remote = registryAdapter(endpoint);
  const options = {
    registry: endpoint,
    readRegistry: endpoint,
    runDir: f.runDir,
    adapter: remote.adapter,
  };
  await assert.rejects(planImport(f.bundle, options), /HTTPS/);
  await withHttpRegistries([endpoint], async () => {
    await planImport(f.bundle, options);
    await importBundle(f.bundle, options);
  });
  const acceptance = await acceptanceFile(f, { writeRegistry: endpoint, readRegistry: endpoint });
  await assert.rejects(
    promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: acceptance }),
    /HTTPS/,
  );
  await assert.rejects(rollbackRun(f.runDir, { adapter: remote.adapter }), /HTTPS/);
  await withHttpRegistries([endpoint], async () => {
    await promoteRun(f.runDir, { adapter: remote.adapter, acceptanceFile: acceptance });
    assert.equal(remote.get(f.pkg.name).tags.latest, '1.0.0');
    await rollbackRun(f.runDir, { adapter: remote.adapter });
    assert.equal(remote.get(f.pkg.name).tags.latest, undefined);
  });
});

test('resolvePublishTag 高于远端 latest 用 latest，不高于用语义化分支 tag', () => {
  assert.equal(resolvePublishTag('1.0.0', null), 'latest');
  assert.equal(resolvePublishTag('2.0.0', '1.5.0'), 'latest');
  assert.equal(resolvePublishTag('1.5.0', '1.5.0'), null);
  assert.equal(resolvePublishTag('1.5.0', '2.0.0'), 'release-1');
  assert.equal(resolvePublishTag('1.3.2', '1.5.0'), 'release-1.3');
  assert.equal(resolvePublishTag('1.3.2', '2.0.0', 'beta'), 'beta');
});

test('publishBundle 一键上传、按版本号更新正式 tag 并清理临时 tag（支持内网 HTTP）', async (t) => {
  const f = await fixture(t);
  const endpoint = 'http://registry.internal:4873/npm/';
  const remote = registryAdapter(endpoint);
  const published = await publishBundle(f.bundle, {
    registry: endpoint,
    runDir: f.runDir,
    adapter: remote.adapter,
  });
  assert.equal(published.phase, 'promoted');
  assert.equal(remote.get(f.pkg.name).tags.latest, '1.0.0');
  assert.equal(
    Object.keys(remote.get(f.pkg.name).tags).some((tag) => tag.startsWith('offline-import-')),
    false,
  );
  assert.deepEqual(published.publishedTags, [
    { name: f.pkg.name, tag: 'latest', before: null, after: '1.0.0' },
  ]);

  // 远端已有更高版本 2.0.0 时，发布 1.0.0 不覆盖 latest，改用 v1。
  const f2 = await fixture(t);
  const remote2 = registryAdapter(endpoint);
  remote2.get(f2.pkg.name).tags.latest = '2.0.0';
  const publishedOld = await publishBundle(f2.bundle, {
    registry: endpoint,
    runDir: f2.runDir,
    adapter: remote2.adapter,
  });
  assert.equal(publishedOld.phase, 'promoted');
  assert.equal(remote2.get(f2.pkg.name).tags.latest, '2.0.0');
  assert.equal(remote2.get(f2.pkg.name).tags['release-1'], '1.0.0');
  assert.equal(
    Object.keys(remote2.get(f2.pkg.name).tags).some((tag) => tag.startsWith('offline-import-')),
    false,
  );
});
