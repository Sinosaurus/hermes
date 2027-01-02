// 文件职责：发布流程入口：组织版本导入、验收提升和条件回滚。
import path from 'node:path';
import * as common from '../lib/index.js';
import { adapters, failure, type PublishOptions } from './publishing/context.js';
import {
  withRun,
  loadRun,
  persist,
  result,
  verifyRunBundle,
  createImportRun,
  resumeImportRun,
} from './publishing/run.js';
import { verifyAll, importVersions } from './publishing/versions.js';
import { cleanupTemporary, restoreTags } from './publishing/tags.js';
import {
  acceptance,
  plannedTagChanges,
  smartTagChanges,
  applyTagChanges,
  verifyPromotedTags,
} from './publishing/promotion.js';
export { planImport } from './publishing/plan.js';
export type { PublishOptions } from './publishing/context.js';

/** 一键发布：自动校验 bundle、上传缺失版本、按 semver 规则更新正式 tag 并清理临时 tag。 */
export async function publishBundle(bundle: string, options: PublishOptions = {}) {
  const absoluteBundle = await common.canonicalPath(bundle);
  const registry = common.normalizeRegistry(options.registry ?? '');
  const readRegistry = common.normalizeRegistry(options.readRegistry ?? registry);
  const relativeRun = options.runDir
    ? path.relative(absoluteBundle, await common.canonicalPath(options.runDir))
    : '';
  if (
    options.runDir &&
    (relativeRun === '' ||
      (!path.isAbsolute(relativeRun) &&
        relativeRun !== '..' &&
        !relativeRun.startsWith(`..${path.sep}`)))
  )
    throw failure('Run directory must be outside the frozen bundle');
  return withRun(options.runDir, async (dir, empty) => {
    const api = adapters(options, 'publish');
    const normalized = { ...options, registry, readRegistry };
    const { identity, state } = empty
      ? await createImportRun(dir, absoluteBundle, normalized, api)
      : await resumeImportRun(dir, absoluteBundle, normalized);
    if (state.phase !== 'promoted') {
      await importVersions(api, identity, state, dir);
    } else {
      await verifyAll(api, identity, state, dir);
    }
    const packageNames = new Set(identity.manifest.packages.map((pkg) => pkg.name));
    const progress = { completed: 0 };
    api.progress({
      phase: 'promote-tags',
      completed: 0,
      total: packageNames.size,
      name: undefined,
      version: undefined,
    });
    const changes = await smartTagChanges(api, identity, state, options.tag, progress);
    if (changes.length) {
      state.phase = 'promoting';
      await persist(dir, state);
      try {
        await applyTagChanges(api, identity, state, dir, changes, progress);
      } catch (error) {
        await restoreTags(api, identity, state, dir);
        state.phase = 'promotion-failed';
        state.error = failure('Publish tag update stopped', error).message;
        await persist(dir, state);
        throw error;
      }
    }
    state.phase = 'promoted';
    delete state.error;
    delete state.rollbackPending;
    await persist(dir, state);
    await cleanupTemporary(api, identity, state, dir);
    return {
      ...result(identity, state, api),
      publishedTags: changes.map(({ name, tag, before, after }) => ({ name, tag, before, after })),
    };
  });
}

/** 使用本 run 的临时 tag 导入版本；正式 tag 必须经 promoteRun 提升。 */
export async function importBundle(bundle: string, options: PublishOptions = {}) {
  const absoluteBundle = await common.canonicalPath(bundle);
  const registry = common.normalizeRegistry(options.registry ?? '');
  const readRegistry = common.normalizeRegistry(options.readRegistry ?? registry);
  const relativeRun = options.runDir
    ? path.relative(absoluteBundle, await common.canonicalPath(options.runDir))
    : '';
  if (
    options.runDir &&
    (relativeRun === '' ||
      (!path.isAbsolute(relativeRun) &&
        relativeRun !== '..' &&
        !relativeRun.startsWith(`..${path.sep}`)))
  )
    throw failure('Run directory must be outside the frozen bundle');
  return withRun(options.runDir, async (dir, empty) => {
    const api = adapters(options, 'import');
    const normalized = { ...options, registry, readRegistry };
    const { identity, state } = empty
      ? await createImportRun(dir, absoluteBundle, normalized, api)
      : await resumeImportRun(dir, absoluteBundle, normalized, api);
    if (state.phase === 'promoted') {
      await verifyAll(api, identity, state, dir);
      return result(identity, state, api);
    }
    return importVersions(api, identity, state, dir);
  });
}

/** 验收记录与批次匹配后，按冻结计划提升正式 tag。 */
export async function promoteRun(runDir: string, options: PublishOptions = {}) {
  return withRun(runDir, async (dir, created) => {
    if (created) throw failure('No import run exists');
    const { identity, state } = await loadRun(dir);
    if (!['versions-ready', 'promoting', 'promotion-failed', 'promoted'].includes(state.phase))
      throw failure('Import has not reached versions-ready');
    const api = adapters(options, 'promote');
    await verifyRunBundle(identity, api);
    const totalTags = identity.manifest.tagPlan.reduce(
      (total, plan) => total + Object.keys(plan.set).length,
      0,
    );
    const progress = { completed: 0 };
    const reportTagProgress = () =>
      api.progress({
        phase: 'promote-tags',
        completed: progress.completed,
        total: totalTags,
        name: undefined,
        version: undefined,
      });
    if (options.dryRun) {
      await verifyAll(api, identity, state, dir, false);
      reportTagProgress();
      if (state.phase === 'promoted') {
        await verifyPromotedTags(api, identity, progress);
        return {
          ...result(identity, state, api),
          dryRun: true as const,
          tagChanges: [],
          externalConflicts: [],
          overwriteConflicts: [],
        };
      }
      const preview = await plannedTagChanges(
        api,
        identity,
        state,
        options.overwriteTags,
        progress,
        true,
      );
      return {
        ...result(identity, state, api),
        dryRun: true as const,
        tagChanges: preview.changes,
        externalConflicts: preview.externalConflicts,
        overwriteConflicts: preview.overwriteConflicts,
      };
    }
    const accepted = await acceptance(identity, options.acceptanceFile);
    await verifyAll(api, identity, state, dir);
    reportTagProgress();
    if (state.phase === 'promoted') {
      await verifyPromotedTags(api, identity, progress);
      await cleanupTemporary(api, identity, state, dir);
      return result(identity, state, api);
    }
    state.acceptance = accepted;
    state.phase = 'promoting';
    await persist(dir, state);
    try {
      const { changes, externalConflicts, overwriteConflicts } = await plannedTagChanges(
        api,
        identity,
        state,
        options.overwriteTags,
        progress,
      );
      if (externalConflicts.length)
        throw failure(`Tag changed outside this run: ${externalConflicts.join(', ')}`);
      if (overwriteConflicts.length && !options.overwriteTags)
        throw failure(`Existing tag requires --overwrite-tags: ${overwriteConflicts.join(', ')}`);
      await applyTagChanges(api, identity, state, dir, changes, progress);
    } catch (error) {
      await restoreTags(api, identity, state, dir);
      state.phase = 'promotion-failed';
      state.error = failure('Promotion stopped', error).message;
      await persist(dir, state);
      throw error;
    }
    state.phase = 'promoted';
    delete state.error;
    delete state.rollbackPending;
    await persist(dir, state);
    await cleanupTemporary(api, identity, state, dir);
    return result(identity, state, api);
  });
}

/** 按当前 tag 值条件回滚，可重复执行，保留已上传的包版本。 */
export async function rollbackRun(runDir: string, options: PublishOptions = {}) {
  return withRun(runDir, async (dir, created) => {
    if (created) throw failure('No import run exists');
    const { identity, state } = await loadRun(dir);
    const api = adapters(options, 'rollback');
    api.stats.total = identity.manifest.packages.length;
    state.phase = 'rolling-back';
    await persist(dir, state);
    const pending = await restoreTags(api, identity, state, dir);
    await cleanupTemporary(api, identity, state, dir);
    state.phase =
      pending.length || state.cleanupPending?.length ? 'rollback-pending' : 'rolled-back';
    await persist(dir, state);
    return result(identity, state, api);
  });
}
