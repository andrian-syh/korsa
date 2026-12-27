import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initVault } from '../dist/cli/init.js';
import { runCompilePipeline } from '../dist/cli/pipeline.js';
import { measureSession } from '../dist/cli/session-cost.js';
import { estimateTokens } from '../dist/core/budget.js';
import { loadVaultConfig } from '../dist/core/config.js';
import { addTopicEntry, createDecision, liveEntries, loadProjectMemory, writeWorkingHandoff } from '../dist/core/memory.js';
import { buildRecallUnits, formatRecallHits, recall, spotlightWrap } from '../dist/core/recall.js';

function parseCli(argv) {
  const opts = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--vault' && argv[i + 1]) opts.vault = argv[++i];
    else if (arg === '--project' && argv[i + 1]) opts.project = argv[++i];
    else if (arg === '--queries' && argv[i + 1]) opts.queries = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/benchmark-recall.mjs [--vault <dir>] [--project <slug>] [--queries <json>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }
  return opts;
}

function buildSyntheticVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-bench-'));
  const vaultDir = path.join(root, 'vault');
  const homeDir = path.join(root, 'home');
  initVault({ vaultDir, project: 'app' });

  const add = (topic, text, tags = [], aliases = []) => {
    const res = addTopicEntry({ vaultDir, project: 'app', topic, text, tags, aliases, actor: 'bench:dev' });
    return `${topic}#${res.id}`;
  };

  const refs = {
    jwtTtl: add('auth', 'JWT access tokens expire after 15 minutes and refresh tokens rotate on every use.', ['jwt', 'tokens'], ['authentication']),
    pkce: add('auth', 'Desktop OAuth flows use PKCE S256 with a loopback HTTP listener on 127.0.0.1.', ['oauth', 'pkce']),
    csrf: add('auth', 'Every state-changing dashboard HTTP request checks Host, Origin, and X-Korsa-Token.', ['csrf', 'security']),
    cookie: add('auth', 'Browser session cookies use HttpOnly and SameSite=Strict with a 400-day Max-Age.', ['cookie', 'session']),
    secretScan: add('auth', 'Secret scanning strips null bytes in latin1 mode so UTF-16 credentials cannot bypass checks.', ['secrets']),

    atomicWrite: add('storage', 'atomicWriteFileSync writes a temporary sibling file and retries rename up to five times on EPERM.', ['filesystem'], ['atomic']),
    vaultLock: add('storage', 'withVaultLock is synchronous only; passing an async callback releases .korsa.lock at the first await.', ['locking']),
    historyCap: add('storage', 'Device history keeps the newest 20 versions per file under 0o600 permissions.', ['history']),
    compaction: add('storage', 'Topic compaction preserves retraction tombstones and carries transitive supersedes IDs forward.', ['compaction']),
    sqliteBan: add('storage', 'Plane A stays plain UTF-8 Markdown and YAML without SQLite or vector databases.', ['invariants']),

    driveSplit: add('sync', 'Google Drive appProperties cap each key plus value at 124 UTF-8 bytes, so long paths split across korsaPath1..N.', ['gdrive']),
    driveLoss: add('sync', 'Sync restores a side that lost all tracked files instead of propagating mass deletions when tracked files exceed one.', ['gdrive', 'recovery']),
    gitMerge: add('sync', 'Git sync merges commits with git merge-tree without touching the working tree until all blobs pass secret checks.', ['git']),
    handover: add('sync', 'When core ownership moves between providers, handOverSettings delivers korsa.yaml once more to the prior provider.', ['hybrid']),
    cjkFact: add('sync', '日本語の同期メモは文字バイグラムで検索され、空白がなくても一致します。', ['i18n', 'cjk']),

    wcag: add('ui', 'Dashboard themes and five accents verify WCAG AA 4.5:1 text contrast and 3:1 control borders in tests.', ['contrast', 'a11y']),
    csp: add('ui', 'Dashboard HTML enforces STRICT_CSP with no inline styles, inline scripts, or innerHTML.', ['csp', 'xss']),
    drafts: add('ui', 'Unsaved editor buffers live in an in-memory Map and trigger beforeunload until saved or discarded.', ['editor', 'drafts']),
    sseTabs: add('ui', 'Hidden dashboard tabs close their EventSource SSE stream so seven or more open tabs do not stall.', ['sse']),
    skillNames: add('ui', 'Files view displays each skill by its folder slug instead of repeating SKILL.md.', ['files']),
  };

  const d1 = createDecision({
    vaultDir,
    project: 'app',
    slug: 'plaintext-crdt',
    title: 'Plain-text itemized memory with line-level merge',
    summary: 'Store facts as hashed one-line bullets so sync merges cleanly without a database.',
    context: 'Developers switch between agents and devices.',
    decision: 'Use deterministic SHA-256 line IDs with supersedes and retracts tags.',
    actor: 'bench:dev',
  });
  const d2 = createDecision({
    vaultDir,
    project: 'app',
    slug: 'token-budget-cap',
    title: 'Drop weak BM25 hits under 40 percent relative score',
    summary: 'Filter low-signal recall hits for agents while keeping full results in the dashboard.',
    context: 'Fixed top-5 filling added off-topic facts to agent prompts.',
    decision: 'Apply a quadratic length-adjusted 0.4 relative cutoff in agent recall.',
    actor: 'bench:dev',
  });
  writeWorkingHandoff({
    vaultDir,
    homeDir,
    project: 'app',
    device: 'laptop',
    harness: 'cli',
    branch: 'feat/rc1',
    status: 'active',
    objective: 'Finish 1.0 release candidate readiness and verify Windows CI concurrency.',
    nextSteps: ['Run benchmark script', 'Update compatibility docs'],
  });

  const queries = [
    { query: 'JWT tokens refresh expiry', expectedRefs: [refs.jwtTtl] },
    { query: 'atomicWriteFileSync EPERM rename', expectedRefs: [refs.atomicWrite] },
    { query: 'withVaultLock async await', expectedRefs: [refs.vaultLock] },
    { query: 'Google Drive 124 bytes korsaPath', expectedRefs: [refs.driveSplit] },
    { query: 'git merge-tree secrets check', expectedRefs: [refs.gitMerge] },
    { query: 'WCAG contrast dashboard accents', expectedRefs: [refs.wcag] },
    { query: 'EventSource hidden tabs SSE', expectedRefs: [refs.sseTabs] },
    { query: '日本語 バイグラム', expectedRefs: [refs.cjkFact] },
    { query: '40 percent weak recall cutoff', expectedRefs: [`decision:${d2.id}`, `decision:${d1.id}`] },
    { query: 'release candidate Windows CI', expectedRefs: ['working:laptop'] },
    { query: 'kubernetes helm ingress prometheus', expectedRefs: [] },
    { query: 'terraform aws eks cluster vpc', expectedRefs: [] },
  ];

  return {
    root,
    vaultDir,
    homeDir,
    project: 'app',
    queries,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }),
  };
}

function evaluateMode(units, project, queries, estimator, weak) {
  let totalTokens = 0;
  let positiveCount = 0;
  let hitsAt5 = 0;
  let reciprocalRankSum = 0;
  let negativeCount = 0;
  let negativeFalsePositives = 0;
  const details = [];

  for (const item of queries) {
    const hits = recall(units, item.query, { limit: 5, maxTokens: 2000, weak });
    const formatted = hits.length > 0 ? spotlightWrap(project, formatRecallHits(hits, true)) : 'No matching memory entries.';
    const tokens = estimateTokens(formatted, estimator);
    totalTokens += tokens;

    const returnedRefs = hits.map((h) => h.ref);
    const hasExpected = Array.isArray(item.expectedRefs);
    if (hasExpected && item.expectedRefs.length > 0) {
      positiveCount++;
      const rankIdx = returnedRefs.findIndex((r) => item.expectedRefs.includes(r));
      if (rankIdx >= 0) {
        hitsAt5++;
        reciprocalRankSum += 1 / (rankIdx + 1);
      }
    } else if (hasExpected && item.expectedRefs.length === 0) {
      negativeCount++;
      if (hits.length > 0) negativeFalsePositives++;
    }
    details.push({ query: item.query, tokens, returnedRefs });
  }

  return {
    avgTokens: queries.length > 0 ? Math.round(totalTokens / queries.length) : 0,
    precisionAt5: positiveCount > 0 ? Number((hitsAt5 / positiveCount).toFixed(3)) : null,
    mrr: positiveCount > 0 ? Number((reciprocalRankSum / positiveCount).toFixed(3)) : null,
    negativeQueries: negativeCount,
    negativeFalsePositives,
    details,
  };
}

function parseQueriesFile(filePath) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('Queries JSON must be an array of { query, expectedRefs? } objects');
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.query !== 'string' || !item.query.trim()) {
      throw new Error(`Query entry #${i} must have a non-empty string "query"`);
    }
    const refs = item.expectedRefs;
    if (refs !== undefined && refs !== null && (!Array.isArray(refs) || refs.some((r) => typeof r !== 'string'))) {
      throw new Error(`Query entry #${i} "expectedRefs" must be null or an array of strings`);
    }
  }
  return parsed;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.project && !opts.vault) throw new Error('--project requires --vault');
  const synthetic = opts.vault ? null : buildSyntheticVault();
  try {
    const vaultDir = path.resolve(opts.vault ?? synthetic.vaultDir);
    const homeDir = synthetic ? synthetic.homeDir : os.homedir();
    const cfg = loadVaultConfig(vaultDir);
    const project = opts.project ?? cfg.defaultProject;
    const memory = loadProjectMemory(vaultDir, project);
    const units = buildRecallUnits(memory);

    let queries;
    if (opts.queries) {
      queries = parseQueriesFile(opts.queries);
    } else if (synthetic) {
      queries = synthetic.queries;
    } else {
      queries = memory.topics
        .filter((t) => t.status === 'active')
        .slice(0, 10)
        .map((t) => {
          const live = liveEntries(t.entries).map((e) => `${t.slug}#${e.id}`);
          return { query: [t.title, ...t.tags].join(' '), expectedRefs: live.length > 0 ? live : null };
        });
      if (queries.length === 0) {
        throw new Error(`No active topics found in project "${project}". Pass --queries <json> to benchmark this vault.`);
      }
    }

    const fullMemoryText = units.map((u) => u.text).join('\n');
    const fullMemoryTokens = estimateTokens(spotlightWrap(project, fullMemoryText), cfg.tokenEstimator);
    const noCutoff = evaluateMode(units, project, queries, cfg.tokenEstimator, true);
    const korsaDefault = evaluateMode(units, project, queries, cfg.tokenEstimator, false);

    const compiled = await runCompilePipeline({ vaultDir, project, homeDir, refreshCatalog: false });
    const session = measureSession({
      vaultDir,
      homeDir,
      project,
      targets: compiled.ir.config.targets,
      writes: compiled.writes,
    });

    const reduction = (avg) => (fullMemoryTokens > 0 ? Number((((fullMemoryTokens - avg) / fullMemoryTokens) * 100).toFixed(1)) : 0);
    const report = {
      source: synthetic ? 'synthetic' : 'vault',
      project,
      unitCount: units.length,
      queryCount: queries.length,
      fullMemoryTokens,
      noCutoff: {
        avgTokens: noCutoff.avgTokens,
        avgReductionPct: reduction(noCutoff.avgTokens),
        precisionAt5: noCutoff.precisionAt5,
        mrr: noCutoff.mrr,
        negativeFalsePositives: noCutoff.negativeFalsePositives,
      },
      korsaDefault: {
        avgTokens: korsaDefault.avgTokens,
        avgReductionPct: reduction(korsaDefault.avgTokens),
        precisionAt5: korsaDefault.precisionAt5,
        mrr: korsaDefault.mrr,
        negativeFalsePositives: korsaDefault.negativeFalsePositives,
        cutoffSavedTokensAvg: noCutoff.avgTokens - korsaDefault.avgTokens,
      },
      sessionCost: session,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(`Korsa Recall A/B Benchmark (${report.source}, project "${project}", ${report.unitCount} units, ${report.queryCount} queries)`);
    console.log('');
    console.log('| Mode | Avg tokens/query | vs Full dump | Recall@5 | MRR | Negative false positives |');
    console.log('| :--- | ---: | ---: | ---: | ---: | ---: |');
    console.log(`| Full memory dump | ${fullMemoryTokens} | 0.0% | - | - | - |`);
    console.log(`| Recall without cutoff | ${report.noCutoff.avgTokens} | -${report.noCutoff.avgReductionPct}% | ${report.noCutoff.precisionAt5 ?? '-'} | ${report.noCutoff.mrr ?? '-'} | ${report.noCutoff.negativeFalsePositives} |`);
    console.log(`| Recall default (0.4 cutoff) | ${report.korsaDefault.avgTokens} | -${report.korsaDefault.avgReductionPct}% | ${report.korsaDefault.precisionAt5 ?? '-'} | ${report.korsaDefault.mrr ?? '-'} | ${report.korsaDefault.negativeFalsePositives} |`);
    console.log('');
    console.log(`Cutoff token savings: ${report.korsaDefault.cutoffSavedTokensAvg} tok/query average.`);
  } finally {
    synthetic?.cleanup();
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
