// 文件职责：验证终端摘要、JSON 输出兼容性，以及失败原因和处理提示。
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { writeResult, writeFailure } from '../src/cli/output.js';

function capture(isTTY) {
  let output = '';
  return {
    isTTY,
    write: (value) => {
      output += value;
    },
    text: () => output,
  };
}

const ready = {
  phase: 'versions-ready',
  registry: 'https://registry.internal/',
  stats: { uploaded: 2, uploadBytes: 2048, reused: 1, downloaded: 3, downloadBytes: 4096 },
};

test('terminal summary exposes upload statistics and pending formal tags', () => {
  const stream = capture(true);
  writeResult('import', ready, { run: './runs/default' }, stream);
  assert.match(stream.text(), /正式 tag 尚未提升/);
  assert.match(stream.text(), /上传 2 个 \(2.0 KiB\)/);
  assert.match(stream.text(), /复用 1 个/);
  assert.match(stream.text(), /runs\/default/);
  const partial = capture(true);
  writeResult(
    'rollback',
    { ...ready, phase: 'rollback-pending', rollbackPending: [{}] },
    {},
    partial,
  );
  assert.match(partial.text(), /回滚尚未完成/);
  assert.match(partial.text(), /待恢复 tag：1 项/);
});

test('redirected output and explicit --json retain the complete result', () => {
  for (const [isTTY, options] of [
    [false, {}],
    [true, { json: true }],
  ]) {
    const stream = capture(isTTY);
    writeResult('import', ready, options, stream);
    assert.deepEqual(JSON.parse(stream.text()), ready);
  }
});

test('inventory summary bounds issue output without hiding the full issue count', () => {
  const stream = capture(true);
  writeResult(
    'inventory',
    {
      sourceRoot: '/project/node_modules',
      layout: 'pnpm',
      instances: [{}, {}],
      issues: Array.from({ length: 8 }, (_, i) => ({ path: `issue-${i}`, message: 'broken-link' })),
    },
    {},
    stream,
  );
  assert.match(stream.text(), /2 个包实例.*8 个问题/);
  assert.match(stream.text(), /issue-4/);
  assert.doesNotMatch(stream.text(), /issue-5/);
  assert.match(stream.text(), /--json/);
});

test('failure output redacts secrets and adds an actionable hint in terminal and JSON modes', () => {
  const error = Object.assign(new Error('\x1b[2JFile exists authorization=secret-token'), {
    code: 'EEXIST',
  });
  const terminal = capture(true);
  writeFailure(error, {}, terminal, true);
  assert.match(terminal.text(), /处理建议：.*--out/);
  // oxlint-disable-next-line no-control-regex -- 校验终端 ANSI 转义是否正确输出或清除。
  assert.doesNotMatch(terminal.text(), /secret-token|\x1b/);
  const json = capture(true);
  writeFailure(error, { json: true }, json, true);
  const result = JSON.parse(json.text());
  assert.equal(result.status, 'failed');
  assert.match(result.hint, /不会覆盖/);
  assert.doesNotMatch(result.message, /secret-token/);
  const unsafe = capture(true);
  writeFailure(
    Object.assign(new Error('Recovery output must be separate from the installed tree'), {
      code: 'unsafe-output-path',
    }),
    {},
    unsafe,
    true,
  );
  assert.match(unsafe.text(), /--out.*node_modules.*之外/);
});

test('human summary states coverage uncertainty and actionable next steps', () => {
  const stream = capture(true);
  writeResult(
    'collect',
    {
      bundle: '/bundle',
      packages: 3,
      resources: 0,
      resourceReview: { status: 'pending' },
      coverage: {
        npm: {
          mode: 'registry-expanded',
          status: 'metadata-only-not-runtime-tested',
          profiles: [{ os: 'win32', cpu: 'arm64', matchingPlatformPackages: 0 }],
        },
        static: {
          entries: [],
          knownRuntimePackages: ['electron'],
          review: 'pending',
          missing: 'not-assessed',
          automaticDetection: 'not-performed',
        },
      },
    },
    {},
    stream,
  );
  assert.match(stream.text(), /不代表安装通过/);
  assert.match(stream.text(), /win32\/arm64：0/);
  assert.match(stream.text(), /缺失：未评估/);
  assert.match(stream.text(), /electron/);
  assert.match(stream.text(), /下一步：nova-hm publish/);
});

test('dry-run 摘要列出 tag 变更、覆盖冲突与下一步，不输出正式写入状态', () => {
  const stream = capture(true);
  writeResult(
    'promote',
    {
      dryRun: true,
      phase: 'versions-ready',
      registry: 'https://registry.internal/',
      tagChanges: [
        {
          name: 'demo-package',
          tag: 'latest',
          before: '0.9.0',
          after: '1.0.0',
          status: 'pending',
          requiresOverwrite: true,
        },
      ],
      overwriteConflicts: ['demo-package:latest (0.9.0 -> 1.0.0)'],
      externalConflicts: [],
    },
    {},
    stream,
  );
  assert.match(stream.text(), /只读预演：1 项 tag 变更；覆盖冲突 1 项；外部变更 0 项/);
  assert.match(stream.text(), /demo-package:latest\s+0\.9\.0 -> 1\.0\.0（需 --overwrite-tags）/);
  assert.match(stream.text(), /--overwrite-tags/);
});

test('failure hints explain anonymous HTTP boundaries and Windows npm_execpath discovery', () => {
  const http = capture(true);
  writeFailure(
    new Error(
      'Anonymous HTTP mode refuses project .npmrc in the working directory or its ancestors (/home/user/.npmrc); use a clean directory outside directories containing .npmrc, or HTTPS for authenticated registries',
    ),
    {},
    http,
    true,
  );
  assert.match(http.text(), /仅用于匿名 HTTP/);
  assert.match(http.text(), /HTTPS/);
  const windows = capture(true);
  writeFailure(
    new Error(
      "On Windows run through npm run cli -- ... (npm_execpath is required); or set $env:npm_execpath='C:\\node\\node_modules\\npm\\bin\\npm-cli.js'",
    ),
    {},
    windows,
    true,
  );
  assert.match(windows.text(), /npm_execpath/);
  assert.match(windows.text(), /npm-cli\.js/);
});

test('human output uses a quiet grouping and respects NO_COLOR', (t) => {
  const previous = process.env.NO_COLOR;
  t.onTestFinished(() => {
    if (previous === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previous;
  });
  process.env.NO_COLOR = '1';
  const stream = capture(true);
  writeResult('import', ready, {}, stream);
  assert.match(stream.text(), /\n  版本已上传就绪.*\n  目标仓库/);
  assert.match(stream.text(), /\n\n  下一步：.*nova-hm promote/);
  assert.ok(!stream.text().includes('\u001b'));

  delete process.env.NO_COLOR;
  const json = capture(true);
  writeResult('import', ready, { json: true }, json);
  assert.deepEqual(JSON.parse(json.text()), ready);
  assert.ok(!json.text().includes('\u001b'));
});
