import { codexCollector } from './codex-collector.js';
import { antigravityCollector } from './antigravity-collector.js';
import { claudeCodeCollector } from './claude-code-collector.js';
import { dshCollector } from './dsh-collector.js';
import { kimiCodeCollector } from './kimi-code-collector.js';
import { EXTERNAL_AGENT_IDS } from './types-and-utils.js';

export const COLLECTORS = Object.freeze({
  codex: codexCollector,
  antigravity: antigravityCollector,
  'claude-code': claudeCodeCollector,
  dsh: dshCollector,
  'kimi-code': kimiCodeCollector,
});

export function getCollector(agentId) {
  return Object.hasOwn(COLLECTORS, agentId) ? COLLECTORS[agentId] : null;
}

export function listExternalCollectors() {
  return EXTERNAL_AGENT_IDS.map((id) => COLLECTORS[id]);
}

export function detectAllExternalAgents(agentsConfig = null) {
  const results = Object.create(null);
  for (const collector of listExternalCollectors()) {
    results[collector.id] = collector.detect(agentsConfig?.agents?.[collector.id]);
  }
  return results;
}
