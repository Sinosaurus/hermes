// 文件职责：命令参数与输出流契约；命令解析边界统一验证后交给业务层。
import type { OnProgress, Inventory } from '../core/types.js';

export interface CliOptions {
  json?: boolean;
  progress?: string;
  project?: string;
  package?: string[];
  packagesFile?: string;
  out?: string;
  registry?: string;
  resources?: string;
  allPlatforms?: boolean;
  baseUrl?: string;
  allowHost?: string[];
  allowHttpRegistry?: string[];
  installFlag?: string[];
  nodeModules?: string;
  allowLinkRoot?: string[];
  repack?: boolean;
  bundle?: string;
  readRegistry?: string;
  recovery?: boolean;
  reuseExisting?: boolean;
  run?: string;
  acceptance?: string;
  overwriteTags?: boolean;
  dryRun?: boolean;
  tag?: string;
}
export interface OutputStream {
  isTTY?: boolean;
  write(text: string): unknown;
}
export type CliAction = (options: CliOptions, onProgress: OnProgress) => Promise<CommandResult>;

export type CommandResult =
  | Inventory
  | Awaited<ReturnType<typeof import('../core/resource-export.js').exportResources>>
  | Awaited<ReturnType<typeof import('./actions.js').collectAction>>
  | Awaited<ReturnType<typeof import('../core/publish.js').planImport>>
  | Awaited<ReturnType<typeof import('../core/publish.js').importBundle>>
  | Awaited<ReturnType<typeof import('../core/publish.js').publishBundle>>
  | Awaited<ReturnType<typeof import('../core/publish.js').promoteRun>>;
