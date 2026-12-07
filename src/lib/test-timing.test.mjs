import { describe, expect, it } from 'vitest'
import {
  parseRustTiming,
  parseVitestTiming,
  summarizeCommands,
  summarizePhases,
} from '../../scripts/test-timing.mjs'

describe('test timing reports', () => {
  it('counts the parent Rust harness once when a test runs a nested libtest', () => {
    const log = [
      '    Finished `test` profile [unoptimized + debuginfo] target(s) in 1m 05.25s',
      '     Running unittests src/lib.rs (/tmp/pnds app/debug/deps/pnds_app_lib-0123abcd)',
      'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 12 filtered out; finished in 0.09s',
      'test result: ok. 11 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out; finished in 7.89s',
      '     Running tests/controlled_cli.rs (/tmp/deps/controlled_cli-abcd2345)',
      'test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured; 2 filtered out; finished in 3.21s',
    ].join('\n')

    expect(parseRustTiming(log)).toEqual({
      cargoBuildMs: 65_250,
      suites: [
        {
          name: 'pnds_app_lib',
          passed: 11,
          failed: 0,
          ignored: 2,
          filtered: 0,
          durationMs: 7890,
        },
        {
          name: 'controlled_cli',
          passed: 4,
          failed: 0,
          ignored: 1,
          filtered: 2,
          durationMs: 3210,
        },
      ],
    })
  })

  it('keeps the Vitest wall time separate from worker phase totals', () => {
    expect(
      parseVitestTiming(
        ' Test Files  8 passed | 1 skipped (9)\n' +
          '      Tests  21 passed | 2 skipped (23)\n' +
          '   Duration  3.40s (transform 390ms, setup 17ms, import 8.11s, tests 9.23s, environment 2.61s)'
      )
    ).toEqual({
      durationMs: 3400,
      files: { passed: 8, failed: 0, skipped: 1 },
      tests: { passed: 21, failed: 0, skipped: 2 },
      workerMs: {
        transform: 390,
        setup: 17,
        import: 8110,
        tests: 9230,
        environment: 2610,
      },
    })
  })

  it('does not count unavailable, incomplete or failed measurements in medians', () => {
    expect(
      summarizeCommands([
        { name: 'Rust', status: 'blocked', wallMs: null },
        { name: 'Rust', status: 'failed', wallMs: 90_000 },
        { name: 'Rust', status: 'passed', wallMs: 1000 },
        { name: 'Rust', status: 'passed', wallMs: 1800 },
        { name: 'Vitest', status: 'blocked', wallMs: null },
      ])
    ).toEqual([
      {
        name: 'Rust',
        passed: 2,
        failed: 1,
        blocked: 1,
        medianMs: 1400,
        minMs: 1000,
        maxMs: 1800,
      },
      {
        name: 'Vitest',
        passed: 0,
        failed: 0,
        blocked: 1,
        medianMs: null,
        minMs: null,
        maxMs: null,
      },
    ])
  })

  it('reports the longest phase and labels overlapping totals as span time', () => {
    const events = [
      { fixture: 'node', phase: 'ready', test: 'fast', durationMs: 60 },
      { fixture: 'node', phase: 'ready', test: 'slow', durationMs: 120 },
      { fixture: 'node', phase: 'spawn', test: 'slow', durationMs: 20 },
    ]
    expect(summarizePhases(events)[0]).toMatchObject({
      fixture: 'node',
      phase: 'ready',
      count: 2,
      sumSpanMs: 180,
      medianMs: 90,
      maxMs: 120,
      slowestTest: 'slow',
    })
  })
})
