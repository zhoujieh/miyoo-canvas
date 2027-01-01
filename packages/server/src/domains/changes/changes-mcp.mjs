// @ts-check
import { createAgentAckChanges } from './changes-mcp-ack.mjs';
import { createAgentReportFeedback } from './changes-mcp-feedback.mjs';
import { createAgentGetChanges } from './changes-mcp-query.mjs';
import { createAgentReportChanges } from './changes-mcp-report.mjs';
import { createChangesMcpAuthHelpers } from './changes-mcp-shared.mjs';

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
