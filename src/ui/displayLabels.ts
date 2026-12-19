import { resolveExitRefName } from '@shared/compile/names';
import type { BuiltinExitName, ExitRef, Project } from '@shared/model/types';

export const builtinLineLabels: Record<BuiltinExitName, string> = {
  DIRECT: '直连（DIRECT）',
  REJECT: '拦截（REJECT）',
  PROXY: 'PROXY（客户端当前节点）',
};

/** Preserve project-defined names verbatim, even if they look like a built-in. */
export function displayLineName(project: Project, ref: ExitRef) {
  return ref.kind === 'builtin' ? builtinLineLabels[ref.name] : resolveExitRefName(project, ref);
}

/** Only translate application-generated notices. Quoted names and URLs are project data. */
export function displayNotice(message: string): string {
  return message.split(/(「[^」]*」|https?:\/\/\S+)/gi).map((part, i) => i % 2 ? part : part
    .replace(/小火箭(?:（Shadowrocket）)?/g, 'Shadowrocket')
    .replace(/([\u4e00-\u9fff])Shadowrocket/g, '$1 Shadowrocket')
    .replace(/Shadowrocket([\u4e00-\u9fff])/g, 'Shadowrocket $1')
    .replace(/默认出口（FINAL）/g, '其他（FINAL）')
    .replace(/默认代理|默认出口/g, '默认线路')
    .replace(/策略组或链路|链路或策略组|策略组、链路|链路、策略组/g, '线路')
    .replace(/链路出口|链路|策略组/g, '线路')
    .replace(/未知出口|未找到出口/g, '线路缺失')
    .replace(/拒绝（REJECT）/g, '拦截（REJECT）')
  ).join('');
}
