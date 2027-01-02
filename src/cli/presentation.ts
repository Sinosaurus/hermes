// 文件职责：克制的终端配色；机器输出与 NO_COLOR 不包含颜色转义。
import type { OutputStream } from './types.js';

const actionLabels: Record<string, string> = {
  collect: '收集离线包',
  publish: '一键发布到私服',
  recover: '恢复离线包',
  inventory: '盘点安装树',
  verify: '校验交付包',
  plan: '发布预检',
  import: '临时 tag 导入',
  promote: '提升正式 tag',
  rollback: '回滚 tag',
  'export-resources': '导出静态资源',
};

export function paint(text: string, code: number, stream: OutputStream) {
  return stream.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== 'dumb'
    ? `\x1b[${code}m${text}\x1b[0m`
    : text;
}
export function banner(action: string, stream: OutputStream = process.stderr) {
  if (!stream.isTTY) return;
  const label = actionLabels[action] ?? action;
  stream.write(
    `\n  ${paint('◆', 36, stream)} ${paint('HERMES', 1, stream)}  ${paint(label, 36, stream)} ${paint(`(${action})`, 2, stream)}\n\n`,
  );
}
