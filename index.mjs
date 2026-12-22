// AGH community plugin: Operator Memory (ported from the Codex adapter @aerovato/operator-codex 0.6.1).
//
// Surface mapping (Codex -> AGH):
//   - SessionStart / SubagentStart command hook that ran `operator-helper preamble` and printed the
//     rendered preamble on stdout  ->  `context` hook that returns the same rendered text as one
//     prompt section (`operator-memory/preamble`). `refreshOnRequest` re-renders the section on each
//     request, so new, continued and compacted contexts all carry current memory.
//   - Skills `operator-user-init` / `operator-project-init`  ->  ctx.skills.register with the bundled
//     SKILL.md bodies, invoked by name exactly as upstream instructs.
//   - On-demand Helper diagnostics  ->  one read-only `operator_status` tool that always answers.
//
// The upstream roll-out transcript heuristics (src/rollout.ts) only decide whether a Codex
// resume/fork transcript already carries the preamble. AGH sessions and child agents assemble
// context through this hook port, so no transcript history is inspected here.
//
// Operator Helper is the user-installed npm CLI `@aerovato/operator-helper`. When it is missing, the
// hook returns a bounded, readable notice instead of failing the host, and the status tool reports
// the missing dependency as its answer rather than as a tool error.

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

const Kind = Symbol.for('TypeBox.Kind')

const HELPER_ENV = 'OPERATOR_HELPER_BIN'
const DEFAULT_HELPER = 'operator-helper'
const HELPER_TIMEOUT_MS = 20_000
const STATUS_TIMEOUT_MS = 10_000
const MAX_PREAMBLE_CHARS = 60_000
const MAX_STREAM_BYTES = 2 * 1024 * 1024
const MAX_HOOK_NOTICE_CHARS = 4_000
const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 64
const SECTION_ID = 'operator-memory/preamble'
const SECTION_ORDER = 250

const INSTALL_HINT =
  'Install it with `npm install -g @aerovato/operator-helper` (or set OPERATOR_HELPER_BIN to its absolute path) and retry.'

// Rendered preambles keyed by session + working directory. Helper is a Node CLI, so it is not
// re-spawned on every step of the same session; a stale entry expires after CACHE_TTL_MS.
const preambleCache = new Map()

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function obj(properties, required = []) {
  return {
    [Kind]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required }),
  }
}

function helperCommand() {
  const fromEnv = typeof process.env[HELPER_ENV] === 'string' ? process.env[HELPER_ENV].trim() : ''
  return fromEnv || DEFAULT_HELPER
}

function helperCommandLabel() {
  const command = helperCommand()
  return command.includes('/') || command.includes('\\') ? command : `\`${command}\``
}

// Bounded async spawn: this runs inside the host process, so blocking calls are avoided and every
// failure path resolves with a message instead of throwing.
function runHelper(args, { cwd, timeoutMs = HELPER_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const command = helperCommand()
    const options = { shell: process.platform === 'win32', windowsHide: true }
    if (typeof cwd === 'string' && cwd.trim() !== '') options.cwd = cwd

    let child
    try {
      child = spawn(command, args, options)
    } catch (error) {
      resolve({ ok: false, missing: false, reason: `could not start ${helperCommandLabel()}: ${error?.message || String(error)}` })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish({ ok: false, missing: false, reason: `${helperCommandLabel()} ${args.join(' ')} timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_STREAM_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STREAM_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      const missing = error?.code === 'ENOENT'
      const detail = missing ? `${helperCommandLabel()} was not found on PATH` : error?.message || String(error)
      finish({ ok: false, missing, reason: missing ? `${detail}. ${INSTALL_HINT}` : detail })
    })
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = (stderr.trim() || stdout.trim()).slice(0, 2000)
        finish({
          ok: false,
          missing: false,
          reason: `${helperCommandLabel()} ${args.join(' ')} exited with code ${code}${detail ? `: ${detail}` : ''}`,
        })
        return
      }
      finish({ ok: true, missing: false, stdout })
    })
  })
}

// Prompt-section text is model input: drop control bytes, trim, and bound the length so one very
// large partition cannot exceed the host's 64 KiB section limit without saying so.
function cleanPreamble(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
}

function boundPreamble(value) {
  if (value.length <= MAX_PREAMBLE_CHARS) return value
  const kept = value.slice(0, MAX_PREAMBLE_CHARS)
  return `${kept}\n\n[Operator Memory] preamble truncated: ${value.length - MAX_PREAMBLE_CHARS} more characters were not injected.`
}

function cacheKey(sessionKey, cwd) {
  return `${sessionKey || 'session'}\u0000${cwd || '-'}`
}

function remember(key, value) {
  if (preambleCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = preambleCache.keys().next().value
    if (oldest !== undefined) preambleCache.delete(oldest)
  }
  preambleCache.set(key, { at: Date.now(), value })
}

async function renderPreamble({ sessionKey, cwd } = {}) {
  const key = cacheKey(sessionKey, cwd)
  const cached = preambleCache.get(key)
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value

  const result = await runHelper(['preamble'], { cwd })
  let value
  if (result.ok) {
    const cleaned = cleanPreamble(result.stdout)
    value = cleaned === ''
      ? { ok: false, reason: `${helperCommandLabel()} preamble printed nothing. ${INSTALL_HINT}` }
      : { ok: true, text: boundPreamble(cleaned) }
  } else {
    value = { ok: false, reason: String(result.reason || 'operator-helper preamble failed') }
  }

  // Only successful renders are cached; a repaired Helper is picked up on the next request.
  if (value.ok) remember(key, value)
  return value
}

function statusTool() {
  return [
    {
      name: 'operator_status',
      description:
        'Report whether the Operator Helper CLI is installed and usable, including its resolved command and `operator-helper version` output. Read-only and always answers: a missing or failing Helper is reported as the status, never as a tool error.',
      parameters: obj({}),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
      },
      async execute() {
        const label = helperCommandLabel()
        const result = await runHelper(['version'], { timeoutMs: STATUS_TIMEOUT_MS })

        if (result.ok) {
          const output = cleanPreamble(result.stdout).slice(0, 2000)
          return text(
            [
              'Operator Helper is installed and answered `operator-helper version`.',
              '',
              output === '' ? '(the version command printed nothing)' : output,
              '',
              `Command: ${label}`,
              'Operator Memory preamble injection is available for this session.',
            ].join('\n'),
          )
        }

        if (result.missing) {
          return text(
            [
              'Operator Helper is not installed, so the Operator Memory preamble cannot be rendered.',
              '',
              `Command: ${label}`,
              `Detail: ${result.reason}`,
              '',
              'The bundled `operator-user-init` and `operator-project-init` skills need the same Helper.',
              'Until it is installed the context hook injects this notice instead of memory, and the session can continue.',
            ].join('\n'),
          )
        }

        return text(
          [
            'Operator Helper is present but did not report a usable version.',
            '',
            `Command: ${label}`,
            `Detail: ${result.reason}`,
            '',
            'Repair or reinstall the Helper before relying on Operator Memory.',
          ].join('\n'),
        )
      },
    },
  ]
}

function parseSkill(markdown, fallbackName) {
  const source = String(markdown || '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(source)
  const front = match ? match[1] : ''
  const body = match ? source.slice(match[0].length) : source
  const field = (key) => {
    const line = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm').exec(front)
    return line ? line[1].trim().replace(/^["']|["']$/g, '') : ''
  }
  return {
    name: field('name') || fallbackName,
    description: field('description') || `Bundled Operator Memory skill ${fallbackName}.`,
    body: body.trim() === '' ? `# ${fallbackName}\n` : body,
  }
}

function readSkill(relativePath, fallbackName) {
  try {
    return parseSkill(readFileSync(new URL(relativePath, import.meta.url), 'utf8'), fallbackName)
  } catch {
    return {
      name: fallbackName,
      description: `Bundled Operator Memory skill ${fallbackName}.`,
      body: `# ${fallbackName}\n\nRun the matching \`operator-helper\` setup command and follow its printed guide.`,
    }
  }
}

const SKILLS = [
  ['./skills/operator-user-init/SKILL.md', 'operator-user-init'],
  ['./skills/operator-project-init/SKILL.md', 'operator-project-init'],
]

const UNAVAILABLE_PREFIX =
  'Operator Memory could not load memory because `operator-helper preamble` failed.'

function workspaceOf(hookContext) {
  const root = hookContext?.session?.workspaceRoot
  return typeof root === 'string' && root.trim() !== '' ? root : undefined
}

export const name = 'operator-memory'

export async function apply(ctx) {
  if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
    for (const tool of statusTool()) {
      try {
        ctx.tools.register(tool)
      } catch {
        // A host build without a tools surface must not break the hook and skill registration.
      }
    }
  }

  if (ctx && ctx.skills && typeof ctx.skills.register === 'function') {
    for (const [relativePath, fallbackName] of SKILLS) {
      const skill = readSkill(relativePath, fallbackName)
      try {
        ctx.skills.register({ name: skill.name, description: skill.description, body: skill.body })
      } catch {
        // Same isolation: one unavailable surface never disables the others.
      }
    }
  }

  if (ctx && ctx.hooks && typeof ctx.hooks.register === 'function') {
    try {
      ctx.hooks.register('context', async (_payload, hookContext) => {
        const cwd = workspaceOf(hookContext)
        const sessionKey = hookContext?.session?.key
        const rendered = await renderPreamble({ sessionKey, cwd })
        if (!rendered.ok) {
          return {
            additionalContext: `${UNAVAILABLE_PREFIX} ${rendered.reason}`.slice(0, MAX_HOOK_NOTICE_CHARS),
            refreshOnRequest: true,
          }
        }
        return {
          sections: [{ id: SECTION_ID, order: SECTION_ORDER, text: rendered.text }],
          refreshOnRequest: true,
        }
      })
    } catch {
      // Hook port unavailable on this host build: tools and skills still work.
    }
  }
}

export const main = { name, inject: ['tools', 'skills', 'hooks'], apply }
