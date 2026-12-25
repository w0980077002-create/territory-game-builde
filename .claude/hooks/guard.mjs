#!/usr/bin/env node
// PreToolUse(Bash): stops a leaked secret, a direct or forced push to the live branch, and skipped git hooks.
// Exit 2 blocks the command and returns the reason to the agent. It is a safety net, not a sandbox.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const LIVE = ['main', 'codex-build', 'release/solo-1.0.0'];
const SECRETS = [
  ['Telegram bot token', /\b\d{8,10}:AA[A-Za-z0-9_-]{32,}/],
  ['Supabase secret key', /\bsb_secret_[A-Za-z0-9_-]{16,}/],
  ['Supabase access token', /\bsbp_[a-f0-9]{32,}/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/],
  ['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
];
export function findSecret(text) {
  for (const [name, pattern] of SECRETS) if (pattern.test(text)) return name;
  for (const [jwt] of text.matchAll(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g))
    if (Buffer.from(jwt.split('.')[1], 'base64url').toString().includes('service_role')) return 'Supabase service_role key';
  return null;
}
const added = patch => patch.split('\n').filter(l => l.startsWith('+')).join('\n');
const segments = command => command.split(/&&|\|\||[;|\n]/).map(s => s.trim().split(/\s+/));
const gitArgs = words => {
  const at = words.indexOf('git');
  if (at < 0 || words.slice(0, at).some(w => !/^[A-Za-z_]\w*=/.test(w))) return null;
  let i = at + 1, dir = null;
  while (words[i]?.startsWith('-')) { if (words[i] === '-C') dir = words[i + 1]; i += ['-C', '-c'].includes(words[i]) ? 2 : 1; }
  return { name: words[i], args: words.slice(i + 1), dir };
};
export function check(command, { branch = () => '', diff = () => '', unpushed = () => '' } = {}) {
  const leaked = findSecret(command);
  if (leaked) return `the command contains a ${leaked}. Never pass secrets through commands, GitHub or logs.`;
  for (const words of segments(command)) {
    const git = gitArgs(words);
    if (!git) continue;
    if (['commit', 'push'].includes(git.name) && git.args.includes('--no-verify')) return '--no-verify skips required checks.';
    if (git.name === 'commit') {
      const found = findSecret(added(diff(git.dir)));
      if (found) return `the change being committed contains a ${found}. Remove it before committing.`;
    }
    if (git.name === 'push') {
      const found = findSecret(added(unpushed(git.dir)));
      if (found) return `a commit being pushed contains a ${found}. Rewrite that commit first; it is not published yet.`;
      const refs = git.args.filter(a => !a.startsWith('-')).slice(1);
      const targets = (refs.length ? refs : ['HEAD']).map(r => {
        const to = r.replace(/^\+/, '').split(':').at(-1).replace(/^refs\/heads\//, '').replace(/["']/g, '');
        return to === 'HEAD' ? branch(git.dir) : to;
      });
      if (git.args.some(a => ['--all', '--mirror'].includes(a)) || targets.some(t => LIVE.includes(t)))
        return 'the live branch changes only through a pull request with green CI.';
      if (git.args.some(a => a === '--force' || /^-[a-z]*f[a-z]*$/.test(a)) || refs.some(r => r.startsWith('+')))
        return 'a plain force push can erase another agent\'s work. Use --force-with-lease on your own branch.';
    }
  }
  return null;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const git = (dir, ...args) => {
    try { return execFileSync('git', args, { cwd: dir ?? input.cwd ?? process.cwd(), encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return ''; }
  };
  const reason = check(String(input.tool_input?.command ?? ''), {
    branch: dir => git(dir, 'branch', '--show-current').trim(),
    // New files are included: `git add` often runs in the same command as the commit.
    diff: dir => git(dir, 'diff', 'HEAD', '--no-ext-diff', '-U0') + '\n' + git(dir, 'ls-files', '-o', '--exclude-standard', '--full-name', ':/')
      .split('\n').filter(Boolean).map(file => {
        try {
          const path = join(git(dir, 'rev-parse', '--show-toplevel').trim(), file);
          return statSync(path).size > 1 << 20 ? '' : readFileSync(path, 'utf8').replace(/^/gm, '+');
        } catch { return ''; }
      }).join('\n'),
    unpushed: dir => git(dir, 'log', '-p', '--no-ext-diff', '-U0', 'HEAD', '--not', '--remotes'),
  });
  if (reason) { console.error('Blocked by .claude/hooks/guard.mjs: ' + reason); process.exit(2); }
}
