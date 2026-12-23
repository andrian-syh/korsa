// Every repeat that something must follow has an upper limit, or a crafted text could stall the scan for hours.
const SECRET_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'OpenAI/Anthropic/Stripe secret key (sk-)', re: /\bsk-[A-Za-z0-9_-]{6,}/ },
  { name: 'GitHub classic PAT (ghp_)', re: /\bghp_[A-Za-z0-9]{6,}/ },
  { name: 'GitHub fine-grained PAT (github_pat_)', re: /\bgithub_pat_[A-Za-z0-9_]{6,}/ },
  { name: 'GitHub OAuth/user/server token (gho_/ghu_/ghs_)', re: /\bgh[ous]_[A-Za-z0-9]{20,}/ },
  { name: 'AWS access key (AKIA)', re: /\bAKIA[0-9A-Z]{8,}/ },
  { name: 'Google API key (AIza)', re: /\bAIza[0-9A-Za-z_-]{8,}/ },
  { name: 'PEM private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  // A shorter word without a digit is prose, such as "Bearer authentication".
  { name: 'Literal Bearer token', re: /\bBearer\s+(?!\$\{)(?:(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}|[A-Za-z._~+/=-]{24,})/ },
  { name: 'GitLab PAT (glpat-)', re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { name: 'npm access token (npm_)', re: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { name: 'Slack token (xox?-)', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'DigitalOcean token (dop_v1_)', re: /\bdop_v1_[a-f0-9]{64}\b/ },
  { name: 'JSON Web Token', re: /\beyJ[A-Za-z0-9_-]{10,1024}\.eyJ[A-Za-z0-9_-]{10,8192}\.[A-Za-z0-9_-]{10}/ },
  { name: 'Password in URL', re: /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/?#@:"'<>]+:(?!\$\{)[^\s/?#@"'<>]+@/i },
  { name: 'Google OAuth client secret (GOCSPX-)', re: /\bGOCSPX-[A-Za-z0-9_-]{16,}/ },
  { name: 'Google OAuth access token (ya29.)', re: /\bya29\.[A-Za-z0-9._-]{20,}/ },
  { name: 'Google OAuth refresh token (1//)', re: /(?:^|[\s"'=:])1\/\/[0-9A-Za-z_-]{24,}/ },
  {
    name: 'OAuth JSON credential literal',
    re: /"(?:client_secret|refresh_token)"\s*:\s*"(?!(?:\$\{|<|REDACTED|YOUR_))[^"\s]{12,}"/,
  },
  {
    name: 'Google service account private_key_id',
    re: /"type"\s*:\s*"service_account"[\s\S]{0,400}"private_key_id"\s*:\s*"[a-f0-9]{20,}"/,
  },
];

/** Matches the innermost blocks, so a block inside another one does not end the outer one early. */
const PRIVATE_BLOCK_RE = /<private>(?:(?!<\/?private>)[\s\S])*<\/private>/gi;

/**
 * Replaces each <private>...</private> block with [REDACTED].
 * An unclosed <private> tag hides all trailing content fail-closed so typos never leak secrets.
 */
export function redactPrivate(text: string): string {
  let closed = text;
  for (let before = ''; before !== closed; ) {
    before = closed;
    closed = before.replace(PRIVATE_BLOCK_RE, '[REDACTED]');
  }
  const openIdx = closed.search(/<private>/i);
  return openIdx === -1 ? closed : `${closed.slice(0, openIdx)}[REDACTED]`;
}

export function findSecrets(content: string): string[] {
  const hits: string[] = [];
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(content)) hits.push(name);
  }
  return hits;
}

/** Scans raw bytes of any file type. Dropping NUL bytes also exposes secrets in UTF-16 text. */
export function assertNoSecretsInBytes(content: Buffer, sourceLabel: string): void {
  assertNoSecrets(content.toString('latin1').replaceAll('\0', ''), sourceLabel);
}

export function assertNoSecrets(content: string, sourceLabel = '<input>'): void {
  const hits = findSecrets(content);
  if (hits.length > 0) {
    throw new Error(`Blocked literal secret in "${sourceLabel}": ${hits.join(', ')}`);
  }
}
