import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { loadVaultConfig } from './config.js';
import { normalizeLf, parseFrontmatter } from './frontmatter.js';
import {
  assertNoSymlinkEscape,
  detectCaseCollisions,
  resolvePlaneAPaths,
  toPosixRelPath,
  validateKebabSlug,
  validatePortableRelPath,
} from './paths.js';
import { isIgnoredName, isTextFile } from './plane-a.js';
import { assertNoSecrets, assertNoSecretsInBytes } from './secrets.js';
import { assertUnique, compareAscii } from './sort.js';
import type {
  AgentMemoryScope,
  CanonicalAgent,
  CanonicalHooks,
  CanonicalIR,
  CanonicalRule,
  CanonicalSkill,
  HarnessId,
  McpServerSpec,
  ProvenanceMeta,
  RulePriority,
  RuleTrigger,
  SkillAssetFile,
  Visibility,
} from './types.js';

export const MAX_INCLUDE_DEPTH = 5;
const INCLUDE_RE = /\{\{\s*include:\s*([^}\r\n]+?)\s*\}\}/g;

export function resolveIncludes(
  content: string,
  currentDir: string,
  vaultDir: string,
  options?: { maxDepth?: number; stack?: Set<string>; depth?: number },
): string {
  const maxDepth = options?.maxDepth ?? MAX_INCLUDE_DEPTH;
  const depth = options?.depth ?? 0;
  const stack = options?.stack ?? new Set<string>();
  const resolvedRoot = path.resolve(vaultDir);
  const lf = normalizeLf(content);

  return lf.replace(INCLUDE_RE, (_match, rawTarget: string) => {
    const nextDepth = depth + 1;
    if (nextDepth > maxDepth) {
      throw new Error(`Include depth exceeded maximum of ${maxDepth} at "${rawTarget}"`);
    }
    const target = rawTarget.trim();
    if (target.startsWith('/') || /^[A-Za-z]:/.test(target)) {
      throw new Error(`Include path must be relative, got "${target}"`);
    }
    const candidate = path.resolve(currentDir, target);
    const relFromRoot = path.relative(resolvedRoot, candidate);
    if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      throw new Error(`Include path escapes vault root: "${target}"`);
    }
    validatePortableRelPath(relFromRoot);

    const key = candidate.toLowerCase();
    if (stack.has(key)) {
      throw new Error(`Circular {{include}} detected for "${toPosixRelPath(relFromRoot)}"`);
    }
    if (!fs.existsSync(candidate)) {
      throw new Error(`Included file not found: "${toPosixRelPath(relFromRoot)}"`);
    }
    assertNoSymlinkEscape(resolvedRoot, candidate, 'Include');
    if (!fs.statSync(candidate).isFile()) {
      throw new Error(`Included path is not a file: "${toPosixRelPath(relFromRoot)}"`);
    }

    const rawIncluded = normalizeLf(fs.readFileSync(candidate, 'utf8'));
    assertNoSecrets(rawIncluded, toPosixRelPath(relFromRoot));

    const nextStack = new Set(stack);
    nextStack.add(key);
    return resolveIncludes(rawIncluded, path.dirname(candidate), resolvedRoot, {
      maxDepth,
      depth: nextDepth,
      stack: nextStack,
    });
  });
}

function readOptionalMarkdown(absPath: string, relPath: string, vaultDir: string, allPaths: string[]): string {
  if (!fs.existsSync(absPath)) return '';
  assertNoSymlinkEscape(vaultDir, absPath, relPath);
  allPaths.push(relPath);
  const raw = normalizeLf(fs.readFileSync(absPath, 'utf8'));
  assertNoSecrets(raw, relPath);
  const { body } = parseFrontmatter(raw, { strict: true, label: relPath });
  const stack = new Set<string>([path.resolve(absPath).toLowerCase()]);
  return resolveIncludes(body, path.dirname(absPath), vaultDir, { stack, depth: 0 }).trim();
}

function walkFiles(dir: string, vaultDir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Symlink rejected in vault: "${full}" (zero-symlink policy)`);
    }
    if (isIgnoredName(entry.name)) continue;
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, vaultDir));
    } else if (entry.isFile()) {
      assertNoSymlinkEscape(vaultDir, full, entry.name);
      out.push(full);
    }
  }
  return out.sort(compareAscii);
}

function splitBraceAwareCommaList(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) depth -= 1;
    else if (ch === ',' && depth === 0) {
      const part = value.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = value.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return splitBraceAwareCommaList(value);
  return [];
}

function normalizePriority(value: unknown): RulePriority {
  if (value === 0 || value === 1 || value === 2 || value === 3) return value;
  if (typeof value === 'string' && /^P?[0-3]$/i.test(value.trim())) {
    return Number(value.trim().replace(/^P/i, '')) as RulePriority;
  }
  return 2;
}

function normalizeHarnesses(value: unknown): HarnessId[] | undefined {
  const list = normalizeStringList(value);
  return list.length > 0 ? (list as HarnessId[]) : undefined;
}

function parseProvenance(data: Record<string, unknown>): ProvenanceMeta {
  const pick = (a: string, b: string): string | undefined => {
    const val = data[a] ?? data[b];
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  };
  const createdAt = pick('created_at', 'createdAt');
  const createdBy = pick('created_by', 'createdBy');
  const updatedAt = pick('updated_at', 'updatedAt') ?? (typeof data.updated === 'string' ? data.updated.trim() : undefined);
  const updatedBy = pick('updated_by', 'updatedBy');
  return {
    ...(createdAt ? { createdAt } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(updatedBy ? { updatedBy } : {}),
  };
}

function loadRulesFromDir(
  dirAbs: string,
  relPrefix: string,
  vaultDir: string,
  visibility: Visibility,
  project: string | undefined,
  allPaths: string[],
): CanonicalRule[] {
  if (!fs.existsSync(dirAbs)) return [];
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) {
      throw new Error(`Symlink rejected in vault: "${path.join(dirAbs, e.name)}" (zero-symlink policy)`);
    }
    if (e.isFile() && e.name.endsWith('.md')) files.push(e.name);
  }
  files.sort(compareAscii);

  const rules: CanonicalRule[] = [];
  for (const filename of files) {
    const relPath = validatePortableRelPath(`${relPrefix}/${filename}`);
    allPaths.push(relPath);
    const stem = filename.slice(0, -3);
    validateKebabSlug(stem, `rule filename (${relPath})`);

    const absPath = path.join(dirAbs, filename);
    assertNoSymlinkEscape(vaultDir, absPath, relPath);
    const raw = normalizeLf(fs.readFileSync(absPath, 'utf8'));
    assertNoSecrets(raw, relPath);
    const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });

    const id = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : stem;
    validateKebabSlug(id, `rule id (${relPath})`);

    const rawTrigger = typeof data.trigger === 'string'
      ? data.trigger.trim()
      : typeof data.mode === 'string'
        ? data.mode.trim()
        : 'glob';
    if (!['glob', 'model_decision', 'always_on', 'manual'].includes(rawTrigger)) {
      throw new Error(`Invalid rule trigger "${rawTrigger}" in "${relPath}"`);
    }
    const trigger = rawTrigger as RuleTrigger;

    const description = typeof data.description === 'string' ? data.description.replace(/\s+/g, ' ').trim() : '';
    if (trigger === 'model_decision' && !description) {
      throw new Error(`Rule "${relPath}" with trigger "model_decision" requires a non-empty description`);
    }

    const globs = normalizeStringList(data.globs ?? data.paths ?? data.applyTo);
    if (trigger === 'glob' && globs.length === 0) {
      throw new Error(`Rule "${relPath}" with trigger "glob" requires non-empty globs`);
    }

    let subdir: string | undefined;
    if (typeof data.subdir === 'string' && data.subdir.trim()) {
      subdir = validatePortableRelPath(data.subdir.trim().replace(/\/+$/, ''));
    }

    const excludeAgent = typeof data.excludeAgent === 'string' && data.excludeAgent.trim()
      ? data.excludeAgent.trim()
      : undefined;

    const stack = new Set<string>([path.resolve(absPath).toLowerCase()]);
    const resolvedBody = resolveIncludes(body, path.dirname(absPath), vaultDir, { stack, depth: 0 }).trim();

    rules.push({
      id,
      description,
      trigger,
      globs,
      priority: normalizePriority(data.priority),
      harnesses: normalizeHarnesses(data.harnesses),
      subdir,
      excludeAgent,
      visibility,
      project,
      provenance: parseProvenance(data),
      body: resolvedBody,
      sourcePath: relPath,
    });
  }
  return rules;
}

/** A sync or a file manager can leave the folder of a deleted skill behind. */
const holdsFiles = (dir: string): boolean =>
  fs.readdirSync(dir, { withFileTypes: true }).some((e) => !isIgnoredName(e.name) && (!e.isDirectory() || holdsFiles(path.join(dir, e.name))));

function loadSkills(skillsDir: string, vaultDir: string, allPaths: string[]): CanonicalSkill[] {
  if (!fs.existsSync(skillsDir)) return [];
  const dirEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const dirs: string[] = [];
  for (const e of dirEntries) {
    if (e.isSymbolicLink()) {
      throw new Error(`Symlink rejected in vault: "${path.join(skillsDir, e.name)}" (zero-symlink policy)`);
    }
    if (e.isDirectory() && holdsFiles(path.join(skillsDir, e.name))) dirs.push(e.name);
  }
  dirs.sort(compareAscii);

  const skills: CanonicalSkill[] = [];
  for (const dirName of dirs) {
    validateKebabSlug(dirName, `skill directory (${dirName})`);
    const skillDir = path.join(skillsDir, dirName);
    const skillMdAbs = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMdAbs)) {
      throw new Error(`Skill directory "skills/${dirName}" is missing SKILL.md`);
    }
    assertNoSymlinkEscape(vaultDir, skillMdAbs, `skills/${dirName}/SKILL.md`);

    const relPath = validatePortableRelPath(`skills/${dirName}/SKILL.md`);
    allPaths.push(relPath);
    const raw = normalizeLf(fs.readFileSync(skillMdAbs, 'utf8'));
    assertNoSecrets(raw, relPath);
    const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });

    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : dirName;
    validateKebabSlug(name, `skill name (${relPath})`);
    if (name !== dirName) {
      throw new Error(`Skill frontmatter name "${name}" must match parent directory "${dirName}" (agentskills.io)`);
    }

    const description = typeof data.description === 'string' ? data.description.replace(/\s+/g, ' ').trim() : '';
    if (!description) {
      throw new Error(`Skill "${relPath}" requires a non-empty description (agentskills.io)`);
    }

    const license = typeof data.license === 'string' && data.license.trim() ? data.license.trim() : undefined;
    const compatibility = typeof data.compatibility === 'string' && data.compatibility.trim()
      ? data.compatibility.replace(/\s+/g, ' ').trim()
      : undefined;
    const allowedToolsRaw = data['allowed-tools'];
    const allowedTools = Array.isArray(allowedToolsRaw)
      ? allowedToolsRaw.map((v) => String(v).trim()).filter(Boolean).join(', ') || undefined
      : typeof allowedToolsRaw === 'string' && allowedToolsRaw.trim()
        ? allowedToolsRaw.trim()
        : undefined;
    const whenToUse = typeof data.when_to_use === 'string' && data.when_to_use.trim()
      ? data.when_to_use.replace(/\s+/g, ' ').trim()
      : undefined;
    const userInvocable = typeof data['user-invocable'] === 'boolean' ? data['user-invocable'] : undefined;
    const skillContext = data.context === 'fork' ? ('fork' as const) : undefined;
    const skillAgent = typeof data.agent === 'string' && data.agent.trim() ? data.agent.trim() : undefined;
    const skillModel = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : undefined;
    const skillEffort = typeof data.effort === 'string' && data.effort.trim() ? data.effort.trim() : undefined;
    const argumentHint = typeof data['argument-hint'] === 'string' && data['argument-hint'].trim()
      ? data['argument-hint'].trim()
      : undefined;
    const skillPaths = normalizeStringList(data.paths);
    const metadata = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? Object.fromEntries(Object.entries(data.metadata as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
      : undefined;

    let codexPolicy: Record<string, unknown> | undefined =
      data.codex_policy && typeof data.codex_policy === 'object' && !Array.isArray(data.codex_policy)
        ? (data.codex_policy as Record<string, unknown>)
        : undefined;

    const stack = new Set<string>([path.resolve(skillMdAbs).toLowerCase()]);
    const resolvedBody = resolveIncludes(body, skillDir, vaultDir, { stack, depth: 0 }).trim();

    const extraFiles: SkillAssetFile[] = [];
    for (const fileAbs of walkFiles(skillDir, vaultDir)) {
      const subRel = toPosixRelPath(path.relative(skillDir, fileAbs));
      if (subRel === 'SKILL.md') continue;
      const fullRel = validatePortableRelPath(`skills/${dirName}/${subRel}`);
      allPaths.push(fullRel);

      if (subRel === 'agents/openai.yaml') {
        const yamlRaw = normalizeLf(fs.readFileSync(fileAbs, 'utf8'));
        assertNoSecrets(yamlRaw, fullRel);
        const parsedPolicy = YAML.parse(yamlRaw);
        if (parsedPolicy && typeof parsedPolicy === 'object' && !Array.isArray(parsedPolicy)) {
          codexPolicy = parsedPolicy as Record<string, unknown>;
        }
        continue;
      }

      const rawBuf = fs.readFileSync(fileAbs);
      assertNoSecretsInBytes(rawBuf, fullRel);
      if (isTextFile(subRel, rawBuf)) {
        const text = normalizeLf(rawBuf.toString('utf8'));
        extraFiles.push({ relPath: subRel, content: Buffer.from(text, 'utf8'), isBinary: false });
      } else {
        extraFiles.push({ relPath: subRel, content: rawBuf, isBinary: true });
      }
    }

    skills.push({
      name,
      description,
      license,
      compatibility,
      metadata,
      allowedTools,
      whenToUse,
      disableModelInvocation: data['disable-model-invocation'] === true,
      ...(userInvocable !== undefined ? { userInvocable } : {}),
      ...(skillContext ? { context: skillContext } : {}),
      ...(skillAgent ? { agent: skillAgent } : {}),
      ...(skillModel ? { model: skillModel } : {}),
      ...(skillEffort ? { effort: skillEffort } : {}),
      ...(argumentHint ? { argumentHint } : {}),
      ...(skillPaths.length > 0 ? { paths: skillPaths } : {}),
      harnesses: normalizeHarnesses(data.harnesses),
      codexPolicy,
      body: resolvedBody,
      rawContent: raw,
      extraFiles,
      sourcePath: relPath,
    });
  }

  assertUnique(skills, (s) => s.name, (s) => s.sourcePath, 'skill name');
  return skills.sort((a, b) => compareAscii(a.name, b.name));
}

function loadAgentsFromDir(
  dirAbs: string,
  relPrefix: string,
  vaultDir: string,
  visibility: Visibility,
  allPaths: string[],
): CanonicalAgent[] {
  if (!fs.existsSync(dirAbs)) return [];
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) {
      throw new Error(`Symlink rejected in vault: "${path.join(dirAbs, e.name)}" (zero-symlink policy)`);
    }
    if (e.isFile() && e.name.endsWith('.md')) files.push(e.name);
  }
  files.sort(compareAscii);

  const agents: CanonicalAgent[] = [];
  for (const filename of files) {
    const relPath = validatePortableRelPath(`${relPrefix}/${filename}`);
    allPaths.push(relPath);
    const stem = filename.slice(0, -3);
    validateKebabSlug(stem, `agent filename (${relPath})`);

    const absPath = path.join(dirAbs, filename);
    assertNoSymlinkEscape(vaultDir, absPath, relPath);
    const raw = normalizeLf(fs.readFileSync(absPath, 'utf8'));
    assertNoSecrets(raw, relPath);
    const { data, body } = parseFrontmatter(raw, { strict: true, label: relPath });

    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : stem;
    validateKebabSlug(name, `agent name (${relPath})`);
    const description = typeof data.description === 'string' ? data.description.replace(/\s+/g, ' ').trim() : '';
    const tools = normalizeStringList(data.tools);
    const disallowedTools = normalizeStringList(data.disallowedTools);
    const model = typeof data.model === 'string' && data.model.trim() ? data.model.trim() : 'inherit';
    const rawScope = typeof data.memory_scope === 'string'
      ? data.memory_scope.trim()
      : typeof data.memory === 'string'
        ? data.memory.trim()
        : 'none';
    const memoryScope = (['none', 'user', 'project', 'local'].includes(rawScope) ? rawScope : 'none') as AgentMemoryScope;
    const effort = typeof data.effort === 'string' && data.effort.trim() ? data.effort.trim() : undefined;
    const permissionMode = typeof data.permissionMode === 'string' && data.permissionMode.trim()
      ? data.permissionMode.trim()
      : undefined;
    const maxTurns = typeof data.maxTurns === 'number' && Number.isInteger(data.maxTurns) && data.maxTurns > 0
      ? data.maxTurns
      : undefined;
    const isolation = typeof data.isolation === 'string' && data.isolation.trim() ? data.isolation.trim() : undefined;
    const agentSkills = normalizeStringList(data.skills);
    const background = typeof data.background === 'boolean' ? data.background : undefined;

    const stack = new Set<string>([path.resolve(absPath).toLowerCase()]);
    const resolvedBody = resolveIncludes(body, path.dirname(absPath), vaultDir, { stack, depth: 0 }).trim();

    agents.push({
      name,
      description,
      tools,
      model,
      memoryScope,
      omitBaseContext: data.omit_base_context === true || data.omitClaudeMd === true,
      visibility,
      ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
      ...(effort ? { effort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(isolation ? { isolation } : {}),
      ...(agentSkills.length > 0 ? { skills: agentSkills } : {}),
      ...(background !== undefined ? { background } : {}),
      harnesses: normalizeHarnesses(data.harnesses),
      body: resolvedBody,
      sourcePath: relPath,
    });
  }
  return agents;
}

function loadStructuredDoc(absBase: string, relBase: string, vaultDir: string, allPaths: string[]): Record<string, unknown> {
  for (const ext of ['.yaml', '.yml', '.json']) {
    const candidate = `${absBase}${ext}`;
    if (!fs.existsSync(candidate)) continue;
    const relPath = `${relBase}${ext}`;
    assertNoSymlinkEscape(vaultDir, candidate, relPath);
    allPaths.push(relPath);
    const raw = normalizeLf(fs.readFileSync(candidate, 'utf8'));
    assertNoSecrets(raw, relPath);
    const parsed = ext === '.json' ? JSON.parse(raw) : YAML.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid structured config in "${relPath}": expected an object`);
    }
    return parsed as Record<string, unknown>;
  }
  return {};
}

function loadMcpServers(
  vaultDir: string,
  project: string,
  allPaths: string[],
): Record<string, McpServerSpec> {
  const shared = loadStructuredDoc(path.join(vaultDir, 'shared', 'mcp'), 'shared/mcp', vaultDir, allPaths);
  const proj = loadStructuredDoc(path.join(vaultDir, 'projects', project, 'mcp'), `projects/${project}/mcp`, vaultDir, allPaths);
  const merged: Record<string, McpServerSpec> = {};
  for (const [doc, visibility] of [[shared, 'shared'], [proj, 'private']] as const) {
    for (const [id, spec] of Object.entries((doc.servers ?? {}) as Record<string, McpServerSpec | null>)) {
      if (!isPlainObject(spec)) throw new Error(`MCP server "${id}" has no settings: expected at least a transport`);
      merged[id] = { ...spec, visibility: spec.visibility ?? visibility };
    }
  }

  for (const [id, spec] of Object.entries(merged)) {
    validateKebabSlug(id, `MCP server id (${id})`);
    if (spec.transport !== 'stdio' && spec.transport !== 'http') {
      throw new Error(
        `Unsupported MCP transport "${String(spec.transport)}" for server "${id}": expected "stdio" or "http" (legacy SSE is unsupported in MCP 2026-07-28)`,
      );
    }
    if (spec.transport === 'stdio' && !spec.command) {
      throw new Error(`MCP stdio server "${id}" requires a command`);
    }
    if (spec.transport === 'http' && !spec.url) {
      throw new Error(`MCP http server "${id}" requires a url`);
    }
  }
  return merged;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function mergeHookRecords(a: unknown, b: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(a) && !isPlainObject(b)) return undefined;
  const left = isPlainObject(a) ? a : {};
  const right = isPlainObject(b) ? b : {};
  const out: Record<string, unknown> = { ...left };
  for (const [k, rv] of Object.entries(right)) {
    const lv = out[k];
    if (Array.isArray(lv) && Array.isArray(rv)) {
      out[k] = [...lv, ...rv];
    } else if (isPlainObject(lv) && isPlainObject(rv)) {
      out[k] = mergeHookRecords(lv, rv);
    } else {
      out[k] = rv;
    }
  }
  return out;
}

function loadHooks(vaultDir: string, project: string, allPaths: string[]): {
  hooks: CanonicalHooks;
  sharedHooks: CanonicalHooks;
} {
  const shared = loadStructuredDoc(path.join(vaultDir, 'shared', 'hooks'), 'shared/hooks', vaultDir, allPaths);
  const proj = loadStructuredDoc(path.join(vaultDir, 'projects', project, 'hooks'), `projects/${project}/hooks`, vaultDir, allPaths);
  const hooks: CanonicalHooks = {};
  for (const key of ['claudeCode', 'antigravity', 'cursor', 'codex'] as const) {
    const merged = mergeHookRecords(shared[key], proj[key]);
    if (merged) hooks[key] = merged;
  }
  return { hooks, sharedHooks: shared as CanonicalHooks };
}

export function loadCanonicalIR(options: {
  vaultDir: string;
  workspaceDir?: string;
  project?: string;
}): CanonicalIR {
  const resolvedVault = path.resolve(options.vaultDir);
  const resolvedWorkspace = path.resolve(options.workspaceDir ?? resolvedVault);
  const config = loadVaultConfig(resolvedVault);
  const project = validateKebabSlug(options.project ?? config.defaultProject, 'project');
  const planeA = resolvePlaneAPaths(resolvedVault);
  const allPaths: string[] = [];

  const globalProfile = readOptionalMarkdown(
    path.join(planeA.coreDir, 'profile.md'),
    'core/profile.md',
    resolvedVault,
    allPaths,
  );
  const globalInvariants = readOptionalMarkdown(
    path.join(planeA.coreDir, 'invariants.md'),
    'core/invariants.md',
    resolvedVault,
    allPaths,
  );
  const projectInvariants = readOptionalMarkdown(
    path.join(planeA.projectsDir, project, 'invariants.md'),
    `projects/${project}/invariants.md`,
    resolvedVault,
    allPaths,
  );

  const sharedRules = loadRulesFromDir(
    path.join(planeA.sharedDir, 'rules'),
    'shared/rules',
    resolvedVault,
    'shared',
    undefined,
    allPaths,
  );
  const projectRules = loadRulesFromDir(
    path.join(planeA.projectsDir, project, 'rules'),
    `projects/${project}/rules`,
    resolvedVault,
    'private',
    project,
    allPaths,
  );
  const rules = [...sharedRules, ...projectRules];
  assertUnique(rules, (r) => r.id, (r) => r.sourcePath, 'rule id');
  rules.sort((a, b) => (a.priority - b.priority) || compareAscii(a.id, b.id));

  const skills = loadSkills(planeA.skillsDir, resolvedVault, allPaths);

  const sharedAgents = loadAgentsFromDir(
    path.join(planeA.sharedDir, 'agents'),
    'shared/agents',
    resolvedVault,
    'shared',
    allPaths,
  );
  const projectAgents = loadAgentsFromDir(
    path.join(planeA.projectsDir, project, 'agents'),
    `projects/${project}/agents`,
    resolvedVault,
    'private',
    allPaths,
  );
  const agents = [...sharedAgents, ...projectAgents];
  assertUnique(agents, (a) => a.name, (a) => a.sourcePath, 'agent name');
  agents.sort((a, b) => compareAscii(a.name, b.name));

  const mcpServers = loadMcpServers(resolvedVault, project, allPaths);
  const { hooks, sharedHooks } = loadHooks(resolvedVault, project, allPaths);

  detectCaseCollisions(allPaths);

  return {
    vaultDir: resolvedVault,
    workspaceDir: resolvedWorkspace,
    project,
    config,
    globalProfile,
    globalInvariants,
    projectInvariants,
    rules,
    skills,
    agents,
    mcpServers,
    hooks,
    sharedHooks,
  };
}
