import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  writeFile,
} from 'node:fs/promises'
import { availableParallelism, release, tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, stripVTControlCharacters } from 'node:util'

const repositoryRoot = () => fileURLToPath(new URL('../', import.meta.url))
const versionTimeoutMs = 10_000

const frontend = { name: 'Vitest', kind: 'frontend' }
const rust = {
  name: 'Rust workspace',
  script: 'rust:test',
  kind: 'rust',
  phases: true,
}
const groups = {
  baseline: [frontend, rust],
  process: [
    {
      ...rust,
      name: 'Rust process fixtures',
      args: [
        '--lib',
        '--',
        'project::controlled_checks::',
        'project::creation::blank_runtime::',
      ],
    },
    {
      ...rust,
      name: 'Controlled CLI',
      args: ['--test', 'controlled_cli'],
      phases: false,
    },
  ],
  ports: [
    {
      ...rust,
      name: 'Rust port fixtures',
      args: [
        '--lib',
        '--',
        'project::session::runtime_ports_tests::',
        'test_support::local_fixture::tests::',
        'project::ports::tests::',
      ],
    },
  ],
  webkit: [
    {
      name: 'AppShell',
      script: 'native:app-shell:verify',
      kind: 'webkit',
      proof: 'Verified real AppShell report:',
    },
    {
      name: 'Project media',
      script: 'native:project:media:verify',
      kind: 'webkit',
      proof: 'Verified native media report:',
    },
  ],
}

function durationMs(value) {
  const match = /^(?:(\d+)m\s+)?(\d+(?:\.\d+)?)(ms|s)$/.exec(value)
  if (!match) return null
  const [, minutes, amount, unit] = match
  return Math.round(
    Number(minutes || 0) * 60_000 + Number(amount) * (unit === 's' ? 1000 : 1)
  )
}

export function parseRustTiming(log) {
  const suites = new Map()
  let currentSuite
  let cargoBuildMs = null
  for (const line of stripVTControlCharacters(log).split(/\r?\n/)) {
    const build = /^\s*Finished .*profile.* in (.+)$/.exec(line)
    if (build) cargoBuildMs = durationMs(build[1])
    const executable = /^\s*Running (?:unittests |tests\/).+ \((.+)\)$/.exec(
      line
    )
    const doctest = /^\s*Doc-tests (\S+)/.exec(line)
    if (executable)
      currentSuite = basename(executable[1]).replace(/-[a-f0-9]+$/, '')
    if (doctest) currentSuite = `doc: ${doctest[1]}`
    const result =
      /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; (\d+) filtered out; finished in ([0-9.]+s)$/.exec(
        line
      )
    if (currentSuite && result) {
      // Keep the last summary within each Cargo harness. Some tests invoke a
      // nested copy of libtest and publish its summary while the parent runs.
      const [, passed, failed, ignored, filtered, duration] = result
      suites.set(currentSuite, {
        name: currentSuite,
        passed: Number(passed),
        failed: Number(failed),
        ignored: Number(ignored),
        filtered: Number(filtered),
        durationMs: durationMs(duration),
      })
    }
  }
  return { cargoBuildMs, suites: [...suites.values()] }
}

export function parseVitestTiming(log) {
  const clean = stripVTControlCharacters(log)
  const counts = line => {
    if (!line) return null
    const value = name =>
      Number(new RegExp(`(\\d+) ${name}`).exec(line)?.[1] ?? 0)
    return {
      passed: value('passed'),
      failed: value('failed'),
      skipped: value('skipped'),
    }
  }
  const duration = /^\s*Duration\s+(\d+(?:\.\d+)?(?:ms|s))(?: \((.+)\))?/m.exec(
    clean
  )
  const workerMs = Object.fromEntries(
    [...(duration?.[2] ?? '').matchAll(/(\w+) (\d+(?:\.\d+)?(?:ms|s))/g)].map(
      ([, phase, elapsed]) => [phase, durationMs(elapsed)]
    )
  )
  return {
    durationMs: duration ? durationMs(duration[1]) : null,
    files: counts(/^\s*Test Files\s+(.+)$/m.exec(clean)?.[1]),
    tests: counts(/^\s*Tests\s+(.+)$/m.exec(clean)?.[1]),
    workerMs,
  }
}

function median(sorted) {
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return (sorted[middle] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2
}

export function summarizeCommands(runs) {
  const names = [...new Set(runs.map(run => run.name))]
  return names.map(name => {
    const selected = runs.filter(run => run.name === name)
    const times = selected
      .filter(run => run.status === 'passed')
      .map(run => run.wallMs)
      .sort((a, b) => a - b)
    return {
      name,
      passed: times.length,
      failed: selected.filter(run => run.status === 'failed').length,
      blocked: selected.filter(run => run.status === 'blocked').length,
      medianMs: median(times),
      minMs: times[0] ?? null,
      maxMs: times.at(-1) ?? null,
    }
  })
}

export function summarizePhases(events) {
  const buckets = new Map()
  for (const event of events) {
    const key = JSON.stringify([event.fixture, event.phase])
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(event)
  }
  return [...buckets.values()]
    .map(values => {
      const sorted = values.sort((a, b) => a.durationMs - b.durationMs)
      const longest = sorted.at(-1)
      const times = sorted.map(event => event.durationMs)
      return {
        fixture: longest.fixture,
        phase: longest.phase,
        count: times.length,
        sumSpanMs: Math.round(times.reduce((sum, value) => sum + value, 0)),
        medianMs: median(times),
        maxMs: longest.durationMs,
        slowestTest: longest.test,
      }
    })
    .sort((a, b) => b.maxMs - a.maxMs)
}

async function runCommand(command, args, env, log, timeoutMs) {
  const file = await open(log, 'w', 0o600)
  try {
    const started = performance.now()
    const child = spawn(command, args, {
      cwd: repositoryRoot(),
      env,
      stdio: ['ignore', file.fd, file.fd],
    })
    let timedOut = false
    const timeout =
      timeoutMs &&
      setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)
    const result = await new Promise(resolve => {
      child.once('error', error =>
        resolve({ code: null, error: error.message })
      )
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    clearTimeout(timeout)
    return {
      ...result,
      wallMs: Math.round(performance.now() - started),
      timedOut,
      log,
    }
  } finally {
    await file.close()
  }
}

function npm(step) {
  const args = ['run', step.script]
  if (step.args?.length) args.push('--', ...step.args)
  return [process.execPath, [process.env.npm_execpath, ...args]]
}

async function readPhases(path) {
  const events = []
  for (const name of await readdir(path)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of (await readFile(join(path, name), 'utf8'))
      .trim()
      .split('\n')) {
      if (line) events.push(JSON.parse(line))
    }
  }
  return events
}

async function measure(step, run, directory, env) {
  const path = join(
    directory,
    `${run}-${step.name.toLowerCase().replaceAll(' ', '-')}`
  )
  await mkdir(path, { mode: 0o700 })
  const [command, args] =
    step.kind === 'frontend'
      ? [
          process.execPath,
          [join(repositoryRoot(), 'node_modules/vitest/vitest.mjs'), 'run'],
        ]
      : npm(step)
  const execution = await runCommand(
    command,
    args,
    { ...env, PNDS_TEST_TIMING_DIR: path },
    join(path, 'output.log')
  )
  const raw = await readFile(execution.log, 'utf8')
  const rustTiming = step.kind === 'frontend' ? null : parseRustTiming(raw)
  const frontendTiming =
    step.kind === 'frontend' ? parseVitestTiming(raw) : null
  const viteBuild = /\bbuilt in (\d+(?:\.\d+)?(?:ms|s))/.exec(
    stripVTControlCharacters(raw)
  )
  let events = []
  let phaseError = null
  try {
    events = await readPhases(path)
  } catch (error) {
    phaseError = error.message
  }
  const phasePath = join(path, 'phases.json')
  await writeFile(phasePath, JSON.stringify(events, null, 2) + '\n')
  const hasCoverage =
    step.kind === 'frontend'
      ? frontendTiming.tests?.passed > 0 && frontendTiming.durationMs !== null
      : step.kind === 'rust'
        ? rustTiming.suites.some(suite => suite.passed > 0)
        : raw.includes(step.proof)
  const expectsPhases = step.kind === 'webkit' || step.phases
  const status =
    execution.code === 0 &&
    hasCoverage &&
    !phaseError &&
    (!expectsPhases || events.length)
      ? 'passed'
      : 'failed'
  return {
    run,
    name: step.name,
    status,
    ...execution,
    hasCoverage,
    rust: rustTiming,
    frontend: frontendTiming,
    viteBuildMs: viteBuild ? durationMs(viteBuild[1]) : null,
    phasePath,
    phaseError,
    phases: summarizePhases(events),
  }
}

async function loopbackError() {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', error => resolve(error.message))
    server.listen(0, '127.0.0.1', () => server.close(() => resolve(null)))
  })
}

async function environment(directory, env) {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const commands = [
    [
      'bundledNode',
      join(
        repositoryRoot(),
        'src-tauri',
        'binaries',
        `node-${arch}-apple-darwin`
      ),
      ['--version'],
    ],
    [
      'cargo',
      '/bin/sh',
      [
        '-c',
        'if [ -r "$HOME/.cargo/env" ]; then . "$HOME/.cargo/env"; fi; exec cargo --version',
      ],
    ],
    ['sourceHead', 'git', ['rev-parse', 'HEAD']],
    [
      'workingStatus',
      'git',
      ['status', '--porcelain=v1', '--untracked-files=normal'],
    ],
  ]
  const entries = await Promise.all(
    commands.map(async ([name, command, args]) => {
      const log = join(directory, `${name}.log`)
      const execution = await runCommand(
        command,
        args,
        env,
        log,
        versionTimeoutMs
      )
      const output = (await readFile(log, 'utf8')).trim()
      return [
        name,
        {
          ...execution,
          value:
            execution.code === 0
              ? name === 'workingStatus'
                ? createHash('sha256').update(output).digest('hex')
                : output
              : null,
        },
      ]
    })
  )
  return Object.fromEntries(entries)
}

async function main() {
  const { values } = parseArgs({
    options: {
      group: { type: 'string', default: 'baseline' },
      runs: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      'npm run test:timing -- [--group baseline|process|ports|webkit] [--runs N]'
    )
    return
  }
  const group = values.group
  if (!Object.hasOwn(groups, group))
    throw new Error(`Unknown timing group ${group}`)
  const runs = Number(values.runs ?? (group === 'baseline' ? 3 : 1))
  if (!Number.isSafeInteger(runs) || runs < 1)
    throw new Error('--runs must be a positive integer')
  if (!process.env.npm_execpath)
    throw new Error('Use npm run test:timing to start the suite')

  const directory = await mkdtemp(join(tmpdir(), 'pnds-test-timing-'))
  const file = join(directory, 'report.json')
  const env = {
    ...process.env,
    NO_COLOR: '1',
    CARGO_TERM_COLOR: 'never',
    RUST_TEST_THREADS: process.env.RUST_TEST_THREADS ?? '4',
  }
  delete env.PNDS_TEST_TIMING_DIR
  const report = {
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    group,
    repetitions: runs,
    platform: process.platform,
    architecture: process.arch,
    osRelease: release(),
    parallelism: availableParallelism(),
    node: process.version,
    rustTestThreads: env.RUST_TEST_THREADS,
    environment: {},
    rustBuild: null,
    samples: [],
    summary: [],
  }
  const save = async () => {
    report.summary = summarizeCommands(report.samples)
    const checkpoint = file + '.next'
    await writeFile(checkpoint, JSON.stringify(report, null, 2) + '\n', {
      mode: 0o600,
    })
    await rename(checkpoint, file)
  }
  console.log(`Timing report ${file}`)
  await save()
  report.environment = await environment(directory, env)
  report.environment.loopbackError = await loopbackError()
  const loopbackBlock = report.environment.loopbackError
  const blocked = ['bundledNode', 'cargo'].filter(
    name => !report.environment[name].value
  )
  let rustBlock = blocked.length
    ? `Version probe failed for ${blocked.join(', ')}`
    : null
  if (!loopbackBlock && !rustBlock && group !== 'webkit') {
    const [command, args] = npm({ script: 'rust:test', args: ['--no-run'] })
    console.log('Preparing Rust test artifacts')
    report.rustBuild = await runCommand(
      command,
      args,
      env,
      join(directory, 'rust-build.log')
    )
    if (report.rustBuild.code !== 0) rustBlock = 'Rust test build failed'
  }
  await save()

  for (let run = 1; run <= runs; run++) {
    for (const step of groups[group]) {
      const name = step.name
      const block =
        loopbackBlock ?? (step.kind === 'frontend' ? null : rustBlock)
      const sample = block
        ? { run, name, status: 'blocked', wallMs: null, reason: block }
        : await measure(step, run, directory, env)
      report.samples.push(sample)
      console.log(
        `${run}/${runs} ${name} — ${sample.status}${sample.wallMs === null ? '' : ` (${sample.wallMs} ms)`}`
      )
      await save()
    }
  }
  for (const result of report.summary) {
    if (result.medianMs !== null) {
      console.log(
        `${result.name} median ${result.medianMs} ms (${result.minMs}–${result.maxMs} ms)`
      )
    }
  }
  if (report.samples.some(sample => sample.status !== 'passed'))
    process.exitCode = 1
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  await main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
