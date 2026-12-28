// 文件职责：绑定外部验收证据，预检全部 tag 后持久化意图、写入并回读。
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RunIdentity, RunState, TagIntent, Acceptance } from '../types.js';
import { failure, valueAt, type Api } from './context.js';
import { currentTags, writeTag } from './tags.js';
import { persist } from './run.js';
import * as common from '../../lib/index.js';

export async function acceptance(identity: RunIdentity, file?: string) {
  if (!file) throw failure('An external acceptance record is required before promotion');
  const record = await common.readJson<Acceptance>(file);
  const invalid = (field: string, detail: string): never => {
    throw failure(`Acceptance record must match: ${field} ${detail}`);
  };
  if (!record || typeof record !== 'object' || Array.isArray(record))
    invalid('record', 'must be a JSON object');
  if (record.status !== 'passed') invalid('status', 'must be "passed"');
  if (record.manifestDigest !== identity.manifestDigest)
    invalid('manifestDigest', 'does not match this bundle');
  let writeRegistry: string;
  try {
    writeRegistry = common.normalizeRegistry(record.writeRegistry);
  } catch {
    return invalid('writeRegistry', 'must be a valid registry URL');
  }
  if (writeRegistry !== identity.registry)
    invalid('writeRegistry', `does not match this run (expected ${identity.registry})`);
  let readRegistry: string;
  try {
    readRegistry = common.normalizeRegistry(record.readRegistry);
  } catch {
    return invalid('readRegistry', 'must be a valid registry URL');
  }
  if (readRegistry !== identity.readRegistry)
    invalid('readRegistry', `does not match this run (expected ${identity.readRegistry})`);
  if (!isDeepStrictEqual(record.targets, identity.manifest.targets))
    invalid('targets', 'do not match this bundle');
  if (record.resourceReview !== 'reviewed') invalid('resourceReview', 'must be "reviewed"');
  if (identity.manifest.resourceReview?.status !== 'reviewed')
    invalid(
      'manifest.resourceReview.status',
      `must be "reviewed" (currently "${identity.manifest.resourceReview?.status ?? 'missing'}"); completed resource review requires updating resources.json review and recollecting a new bundle`,
    );
  if (!Array.isArray(record.evidence) || !record.evidence.length)
    invalid('evidence', 'must be a non-empty array of strings');
  if (record.evidence.some((value) => typeof value !== 'string' || !value.trim()))
    invalid('evidence', 'must contain only non-empty strings');
  return { ...record, readRegistry, file: path.resolve(file), sha256: await common.fileHash(file) };
}

export interface PlannedTagChange extends TagIntent {
  requiresOverwrite: boolean;
}
export interface PlannedTagChanges {
  changes: PlannedTagChange[];
  externalConflicts: string[];
  overwriteConflicts: string[];
}

// 先完成整批 tag 冲突检查再写入；dry-run 只收集冲突与变更，不修改状态或远端。
export async function plannedTagChanges(
  api: Api,
  identity: RunIdentity,
  state: RunState,
  overwriteTags: boolean | undefined,
  progress: { completed: number },
  dryRun = false,
): Promise<PlannedTagChanges> {
  const changes: PlannedTagChange[] = [];
  const externalConflicts: string[] = [];
  const overwriteConflicts: string[] = [];
  for (const plan of identity.manifest.tagPlan ?? []) {
    api.progress({ name: plan.name, version: undefined });
    const tags = await currentTags(api, identity, plan.name);
    for (const [tag, after] of Object.entries(plan.set ?? {})) {
      const before = valueAt(identity.tagSnapshot[plan.name], tag);
      const current = valueAt(tags, tag);
      const label = `${plan.name}:${tag}`;
      const intent = state.tagIntents.find(
        (intent) => intent.name === plan.name && intent.tag === tag,
      );
      if (current === after) {
        if (!dryRun && intent && intent.status !== 'reverted') intent.status = 'applied';
        api.progress({ completed: ++progress.completed, version: after });
        continue;
      }
      if (current !== before) {
        externalConflicts.push(
          `${label} (expected ${before ?? 'missing'}, found ${current ?? 'missing'})`,
        );
        continue;
      }
      const requiresOverwrite = before !== null && before !== after;
      if (requiresOverwrite) overwriteConflicts.push(`${label} (${before} -> ${after})`);
      changes.push({
        name: plan.name,
        tag,
        before,
        after,
        status: intent?.status ?? 'pending',
        requiresOverwrite,
      });
    }
  }
  return { changes, externalConflicts, overwriteConflicts };
}

// 每条变更先记意图，再写远端并回读；断点续跑与回滚以这些记录为依据。
export async function applyTagChanges(
  api: Api,
  identity: RunIdentity,
  state: RunState,
  dir: string,
  changes: PlannedTagChange[],
  progress: { completed: number },
) {
  for (const change of changes) {
    api.progress({ name: change.name, version: change.after });
    const current = valueAt(await currentTags(api, identity, change.name), change.tag);
    if (current !== change.before && current !== change.after)
      throw failure(`Tag changed outside this run: ${change.name}:${change.tag}`);
    const intent =
      state.tagIntents.find((intent) => intent.name === change.name && intent.tag === change.tag) ??
      ({
        name: change.name,
        tag: change.tag,
        before: change.before,
        after: change.after,
        status: 'pending',
      } satisfies TagIntent);
    if (!state.tagIntents.includes(intent)) state.tagIntents.push(intent);
    intent.status = 'pending';
    await persist(dir, state);
    if (current !== intent.after)
      await writeTag(api, identity, intent.name, intent.tag, intent.after);
    if (valueAt(await currentTags(api, identity, intent.name), intent.tag) !== intent.after)
      throw failure(`Tag verification failed for ${intent.name}:${intent.tag}`);
    intent.status = 'applied';
    await persist(dir, state);
    api.progress({ completed: ++progress.completed });
  }
}

export async function verifyPromotedTags(
  api: Api,
  identity: RunIdentity,
  progress: { completed: number },
) {
  for (const plan of identity.manifest.tagPlan ?? []) {
    api.progress({ name: plan.name, version: undefined });
    const tags = await currentTags(api, identity, plan.name);
    if (Object.entries(plan.set ?? {}).some(([tag, version]) => valueAt(tags, tag) !== version))
      throw failure(`Promoted tags changed outside this run: ${plan.name}`);
    api.progress({ completed: (progress.completed += Object.keys(plan.set).length) });
  }
}
