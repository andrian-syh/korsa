import { estimateTokens } from '../core/budget.js';
import { buildRecallUnits, formatRecallHits, recall, spotlightWrap } from '../core/recall.js';
import { loadProjectMemory } from '../core/memory.js';
import type { PlannedWrite, HarnessId } from '../core/types.js';
import { getVisibleMcpTools } from '../mcp/server.js';

export interface AgentCost {
  harness: HarnessId;
  /** Text that is in every session. */
  instructions: number;
  /** Names and descriptions of the skills. */
  skills: number;
  /** Definitions of the korsa tools that load at the start. */
  tools: number;
}

export interface SessionCost {
  agents: AgentCost[];
  memory: { all: number; perSearch: number };
}

/** Agents that load only the tools marked for it and look up the others when they need them. */
const DEFERS_TOOLS = new Set<string>(['claude-code']);
const SAMPLE_SEARCHES = 5;

const isFor = (write: PlannedWrite, harness: string) => write.harness === harness || write.harness === 'universal' || write.harness === 'shared';

/** Whether the text is in every session. OpenCode loads its rules as instructions, and a nested AGENTS.md only counts inside its folder. */
const isAlwaysLoaded = (w: PlannedWrite) => !w.subdir && (w.kind === 'always_on' || (w.kind === 'rule' && w.harness === 'opencode'));

/** What korsa adds to the start of a session of each agent, and what its memory costs on demand. All numbers are estimates. */
export function measureSession(options: {
  vaultDir: string;
  homeDir?: string;
  project: string;
  targets: readonly HarnessId[];
  writes: readonly PlannedWrite[];
}): SessionCost {
  const { vaultDir, homeDir, project, targets, writes } = options;
  const memory = loadProjectMemory(vaultDir, project);
  const text = (w: PlannedWrite) => (typeof w.content === 'string' ? w.content : '');
  const agents = targets.map((harness): AgentCost => {
    // Claude Code reads its own copy of each skill.
    const skills = writes.filter((w) => w.kind === 'skill' && w.path.endsWith('SKILL.md') && !w.metadata?.disableModelInvocation && (harness === 'claude-code' ? w.harness === harness : isFor(w, harness)));
    const tools = getVisibleMcpTools({ vaultDir, homeDir, project, device: '', harness })
      .filter((t) => !DEFERS_TOOLS.has(harness) || (t._meta as Record<string, unknown> | undefined)?.['anthropic/alwaysLoad'] === true)
      .filter((t) => !t.name.startsWith('korsa_app_'));
    return {
      harness,
      instructions: writes.filter((w) => isAlwaysLoaded(w) && isFor(w, harness)).reduce((sum, w) => sum + estimateTokens(text(w)), 0),
      skills: skills.reduce((sum, w) => sum + estimateTokens(`${w.metadata?.name ?? ''} ${w.metadata?.description ?? ''} ${w.metadata?.whenToUse ?? ''}`), 0),
      tools: tools.reduce((sum, { name, description, inputSchema }) => sum + estimateTokens(JSON.stringify({ name, description, inputSchema })), 0),
    };
  });
  const units = buildRecallUnits(memory);
  // The titles of the largest topics stand for what an agent asks.
  const queries = [...memory.topics].sort((a, b) => b.entries.length - a.entries.length).slice(0, SAMPLE_SEARCHES).map((t) => `${t.title} ${t.tags.join(' ')}`);
  const searches = queries.map((q) => estimateTokens(spotlightWrap(project, formatRecallHits(recall(units, q), true))));
  return {
    agents,
    memory: {
      all: units.reduce((sum, u) => sum + estimateTokens(u.text), 0),
      perSearch: searches.length > 0 ? Math.round(searches.reduce((a, b) => a + b, 0) / searches.length) : 0,
    },
  };
}
