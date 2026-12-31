// @ts-check
import { createAgentAckChanges } from './domains/changes/changes-mcp-ack.mjs';
import { createAgentReportFeedback } from './domains/changes/changes-mcp-feedback.mjs';
import { createAgentGetChanges } from './domains/changes/changes-mcp-query.mjs';
import { createAgentReportChanges } from './domains/changes/changes-mcp-report.mjs';
import { createChangesMcpAuthHelpers } from './domains/changes/changes-mcp-shared.mjs';

/**
 * 创建修改单与反馈 MCP 处理器集合（薄装配导出壳）
 * @param {Record<string, any>} deps
 */
export function createChangesMcpHandlers(deps) {
  const auth = createChangesMcpAuthHelpers({
    assertProjectMatches: deps.assertProjectMatches,
    reject: deps.reject,
  });
  return {
    agentGetChanges: createAgentGetChanges(deps, auth),
    agentAckChanges: createAgentAckChanges(deps, auth),
    agentReportChanges: createAgentReportChanges(deps, auth),
    agentReportFeedback: createAgentReportFeedback(),
  };
}
