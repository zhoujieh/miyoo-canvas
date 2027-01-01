// @ts-check
import path from 'node:path';
import { resolveProjectLocation } from '@miyoo/server/project-location';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  autoPrepareSurface,
  cleanupSurfaceResources,
  diagnoseSurfaceEnvironment,
  installHostToolWithConsent,
} from '@miyoo/server/surface-doctor';
import { detectProjectSurfaces } from '../init-project.mjs';
import { boolean, enumeration, readOptionalProfile, tool } from './common.mjs';

export const surfaceDoctorTools = [
  tool(
    'miyoo_doctor',
    '多端环境体检、零风险自愈与分级授权守卫：action="diagnose" 只读检测本机 Web/小程序/iOS/Android/鸿蒙工具链与项目端型并输出自动项/需确认补装项/人工指引；action="auto_prepare" 自动拉起已安装的 iOS 模拟器或 Android AVD（绝不修改业务代码）；action="install_tool" 白名单补装工具（硬锁：必须传 confirm: true 与匹配 planHash）；action="cleanup_resources" 采集完关闭模拟器释放内存（绝不关闭物理真机）。',
    {
      action: enumeration('diagnose', 'auto_prepare', 'install_tool', 'cleanup_resources'),
      surface: enumeration('all', 'web', 'miniapp', 'ios', 'android', 'harmony'),
      deviceId: { type: 'string', minLength: 1, maxLength: 128, description: '可选模拟器 UDID、AVD 名称或 adb/hdc 设备标识。' },
      toolId: enumeration('ios_idb', 'android_platform_tools', 'cocoapods'),
      miniappDir: { type: 'string', minLength: 1, maxLength: 260, description: '可选小程序目录相对项目根目录的路径。' },
      confirm: boolean,
      planHash: { type: 'string', minLength: 8, maxLength: 64, description: '安装确认哈希：必须先用 install_tool（不传 confirm）或 diagnose 获取后再传入。' },
    },
    ['action'],
  ),
];

/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleSurfaceDoctorTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_doctor') throw new Error('未知工具：' + toolName);

  if (args.action === 'diagnose') {
    let projectRoot = null;
    /** @type {string | null} */
    let effectiveCodeRoot = null;
    if (ctx.project) {
      const location = await resolveProjectLocation(ctx.project).catch((/** @type {unknown} */ err) => { logMcpStderr('环境体检解析项目路径失败', err); return null; });
      projectRoot = location?.root ?? null;
      if (projectRoot) {
        const { profileDir, profile } = await readOptionalProfile(projectRoot, ctx.profile, ctx.miyooHomeDir);
        const hasExplicitCodeRoot = Boolean(profileDir && typeof profile?.codeRoot === 'string' && profile.codeRoot.trim());
        effectiveCodeRoot = hasExplicitCodeRoot && profileDir && profile ? path.resolve(profileDir, profile.codeRoot) : projectRoot;
      }
    }
    const detected = effectiveCodeRoot
      ? await detectProjectSurfaces(effectiveCodeRoot).catch((/** @type {unknown} */ err) => { logMcpStderr('环境体检扫描端型失败', err); return { surfaces: /** @type {string[]} */ ([]), evidence: {} }; })
      : { surfaces: /** @type {string[]} */ ([]), evidence: {} };
    const report = await diagnoseSurfaceEnvironment({
      projectDir: effectiveCodeRoot,
      detectedSurfaces: detected.surfaces,
      miniappDir: args.miniappDir,
    });
    return {
      ...report,
      action: 'diagnose',
      ...(detected.surfaces.length ? { surfaceEvidence: detected.evidence } : {}),
    };
  }

  if (args.action === 'auto_prepare') {
    if (args.surface !== 'ios' && args.surface !== 'android') {
      throw new Error('auto_prepare 需要指定 surface 为 "ios" 或 "android"');
    }
    return autoPrepareSurface({
      surface: args.surface,
      deviceId: args.deviceId,
    });
  }

  if (args.action === 'install_tool') {
    if (!args.toolId) {
      throw new Error('install_tool 需要指定 toolId（ios_idb / android_platform_tools / cocoapods）');
    }
    return installHostToolWithConsent({
      toolId: args.toolId,
      confirm: args.confirm === true,
      planHash: args.planHash ?? '',
    });
  }

  if (args.action === 'cleanup_resources') {
    return cleanupSurfaceResources({
      surface: args.surface || 'all',
      deviceId: args.deviceId,
    });
  }

  throw new Error('不支持的 doctor action：' + String(args.action));
}
