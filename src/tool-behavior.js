import { createHash } from 'node:crypto';
import path from 'node:path';

const EXPLORATION = new Set(['read', 'read_image', 'grep', 'glob', 'skill']);
const MUTATIONS = new Set(['write', 'edit', 'apply_patch']);
const BEHAVIOR = {
  exploration: Object.freeze({ kind: 'exploration', mayMutate: false }),
  verification: Object.freeze({ kind: 'verification', mayMutate: true }),
  mutation: Object.freeze({ kind: 'mutation', mayMutate: true }),
  unknown: Object.freeze({ kind: 'unknown', mayMutate: true })
};

// Recognize one literal command. Any unhandled shell syntax stays unknown.
function literalWords(command) {
  if (typeof command !== 'string' || command.length > 4096 || /[\r\n\0]/.test(command)) return null;
  const words = [];
  const token = /(?:[A-Za-z0-9_./:=@,+-]+|'[^']*'|"[^"$`\\!]*")(?=[ \t]|$)/y;
  for (let i = 0; i < command.length;) {
    if (command[i] === ' ' || command[i] === '\t') { i++; continue; }
    token.lastIndex = i;
    const match = token.exec(command);
    if (!match) return null;
    i = token.lastIndex;
    const word = match[0];
    words.push(word[0] === '"' || word[0] === "'" ? word.slice(1, -1) : word);
  }
  return words;
}

const OUTLINE_FLAGS = new Set(['--pub-members', '--help', '--json']);
const OUTLINE_VALUES = new Set(['--view', '--items', '--type', '--match', '--lang', '-l']);
const SEARCH_FLAGS = new Set(['--files-with-matches', '--help', '--json']);
const SEARCH_VALUES = new Set(['-p', '--pattern', '-k', '--kind', '-l', '--lang', '-A', '-B', '-C', '--color', '--heading', '--strictness']);

function acceptsAstOptions(words, flags, values) {
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (/^[^-]/.test(word) || flags.has(word) || /^--json=(stream|compact|pretty)$/.test(word)) continue;
    const equal = word.indexOf('=');
    if (equal > 0 && values.has(word.slice(0, equal)) && word.length > equal + 1) continue;
    if (!values.has(word) || !words[i + 1] || words[i + 1].startsWith('-')) return false;
    i++;
  }
  return true;
}

function shellBehavior(command) {
  const words = literalWords(command);
  if (!words?.length) return BEHAVIOR.unknown;
  const [program, action, ...args] = words;
  if (program === 'ast-grep') {
    if (action === 'outline' && acceptsAstOptions(args, OUTLINE_FLAGS, OUTLINE_VALUES)) return BEHAVIOR.exploration;
    if (action === 'run' && acceptsAstOptions(args, SEARCH_FLAGS, SEARCH_VALUES)) return BEHAVIOR.exploration;
    if (words.length === 2 && (action === '--version' || action === '--help')) return BEHAVIOR.exploration;
  }
  if ((program === 'npm' && (action === 'test' || (action === 'run' && ['test', 'typecheck', 'lint', 'build'].includes(args[0])))) ||
      (program === 'node' && action === '--test') ||
      (program === 'cargo' && ['test', 'check', 'clippy'].includes(action)) || program === 'pytest') {
    return BEHAVIOR.verification;
  }
  return BEHAVIOR.unknown;
}

export function classifyToolBehavior(name, args) {
  if (EXPLORATION.has(name)) return BEHAVIOR.exploration;
  if (MUTATIONS.has(name)) return BEHAVIOR.mutation;
  return name === 'bash' ? shellBehavior(args?.command) : BEHAVIOR.unknown;
}

export function isSerialExploration(name, behavior) {
  return behavior.kind === 'exploration' && name !== 'skill';
}

function normalizedTarget(value, cwd) {
  if (typeof value !== 'string' || !value) return value;
  if (/^[A-Za-z]:[\\/]|^\\\\/.test(value) || /^[A-Za-z]:[\\/]|^\\\\/.test(cwd)) {
    return path.win32.normalize(path.win32.isAbsolute(value) ? value : path.win32.join(cwd, value)).toLowerCase();
  }
  return path.posix.normalize(path.posix.isAbsolute(value) ? value : path.posix.join(cwd, value));
}

export function progressIdentity(name, args, cwd = '', host) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const scope = typeof cwd === 'string' ? cwd : '';
  const { description, ...input } = args;
  if (name === 'read') {
    input.offset ??= 1;
    if (input.limit == null) delete input.limit;
  }
  for (const key of ['file_path', 'path', 'workdir']) {
    if (typeof input[key] === 'string') input[key] = normalizedTarget(input[key], scope);
  }
  if (name === 'bash') {
    input.workdir ??= normalizedTarget(scope, '');
    input.command = literalWords(input.command) ?? input.command;
  }
  const payload = JSON.stringify([name, typeof host === 'string' ? host : null, normalizedTarget(scope, ''),
    Object.keys(input).sort().map(key => [key, input[key]])]);
  return createHash('sha256').update(payload).digest('hex');
}
