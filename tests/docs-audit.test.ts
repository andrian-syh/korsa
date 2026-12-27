import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runCli } from '../src/cli.js';
import { loadMachineConfig } from '../src/core/config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC_FILES = ['README.md', 'INSTALL.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CHANGELOG.md', 'AGENTS.md', 'docs/architecture.md', 'docs/reference.md', 'docs/format.md', 'docs/DESIGN.md'];

const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/u;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const HYPE_RE = /\b(easily|simply|seamless|blazing|pivotal|tapestry|effortlessly|local-first|hardened|world-class|next-gen|revolutionary|best-in-class|ultimate)\b/i;

function stripCodeBlocks(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
}

function headingSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

test('Shipped GitHub docs pass prose hygiene, invisible Unicode, relative links, and anchor checks', () => {
  for (const rel of DOC_FILES) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing required repo doc: ${rel}`);
    const raw = fs.readFileSync(abs, 'utf8');

    // Invisible Unicode attack surface check (ctx topic docs-standards#580a0d).
    assert.equal(INVISIBLE_UNICODE_RE.test(raw), false, `${rel} contains invisible Unicode characters`);

    const prose = stripCodeBlocks(raw);
    assert.equal(/\u2014|\u2013|\u2192/.test(prose), false, `${rel} contains em-dash, en-dash, or arrow in prose`);
    assert.equal(EMOJI_RE.test(prose), false, `${rel} contains emoji in prose`);
    assert.equal(HYPE_RE.test(prose), false, `${rel} contains banned hype/filler wording`);

    // Verify all relative file links and local #anchors resolve.
    const headings = new Set(
      [...raw.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => headingSlug(m[1])),
    );
    for (const m of raw.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = m[1].trim();
      if (/^(https?:|mailto:)/i.test(target)) continue;
      if (target.startsWith('#')) {
        const anchor = target.slice(1);
        assert.ok(headings.has(anchor), `${rel} has dead anchor "#${anchor}"`);
        continue;
      }
      const [filePart, anchor] = target.split('#');
      if (filePart) {
        const linked = path.resolve(path.dirname(abs), filePart);
        assert.ok(fs.existsSync(linked), `${rel} has broken relative link "${target}"`);
        if (!anchor) continue;
        const slugs = [...fs.readFileSync(linked, 'utf8').matchAll(/^#{1,6}\s+(.+)$/gm)].map((h) => headingSlug(h[1]));
        assert.ok(slugs.includes(anchor), `${rel} has dead anchor "${target}"`);
      }
    }
    for (const m of raw.matchAll(/<img\s+[^>]*src="([^"]+)"/gi)) {
      const src = m[1].trim();
      if (!/^https?:/i.test(src)) {
        assert.ok(fs.existsSync(path.resolve(path.dirname(abs), src)), `${rel} has broken image src "${src}"`);
      }
    }
  }

  const mlConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.markdownlint-cli2.jsonc'), 'utf8')) as { globs?: string[] };
  const globs = new Set(mlConfig.globs ?? []);
  for (const rel of DOC_FILES) {
    const covered = globs.has(rel) || (rel.startsWith('docs/') && globs.has('docs/**/*.md'));
    assert.equal(covered, true, `.markdownlint-cli2.jsonc must cover ${rel}`);
  }
});

test('korsa setup persists Plane B machine config and connects MCP servers cleanly with --yes', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-setup-vault-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'korsa-setup-home-'));
  try {
    assert.equal(await runCli(['init', vault, '--project', 'demo']), 0);
    assert.equal(
      await runCli([
        'setup',
        '--vault',
        vault,
        '--home',
        home,
        '--device-id',
        'workstation-1',
        '--by',
        'dev',
        '--connect',
        'antigravity,claude-code',
        '--yes',
      ]),
      0,
    );

    const cfg = loadMachineConfig(home);
    assert.equal(cfg.deviceId, 'workstation-1');
    assert.equal(cfg.author, 'dev');
    assert.equal(cfg.defaultVaultDir, path.resolve(vault));
    assert.ok(fs.existsSync(path.join(home, '.gemini', 'config', 'mcp_config.json')));
    assert.ok(fs.existsSync(path.join(home, '.claude.json')));
  } finally {
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
