import { expect, test } from 'bun:test'
import { planUpdate } from '../src/update-flow'

test('an already-current update still reports a terminal checkpoint', () => {
  const plan = planUpdate({ before: 'abc', after: 'abc', changed: [], hasWatcher: true })
  expect(plan.upToDate).toBe(true)
  expect(plan.restart).toBe(false)
  expect(plan.phases).toEqual([{ phase: 'ready', percent: 100 }])
})

test('a changed checkout restarts when typescript changed and a watcher is running', () => {
  const plan = planUpdate({ before: 'abc', after: 'def', changed: ['src/watcher.ts'], hasWatcher: true })
  expect(plan.upToDate).toBe(false)
  expect(plan.restart).toBe(true)
  expect(plan.phases).toEqual([
    { phase: 'pulled', percent: 60 },
    { phase: 'restarting', percent: 75 },
  ])
})

test('a changed checkout with no watcher finishes with ready instead of restarting', () => {
  const plan = planUpdate({ before: 'abc', after: 'def', changed: ['src/watcher.ts'], hasWatcher: false })
  expect(plan.restart).toBe(false)
  expect(plan.phases.at(-1)).toEqual({ phase: 'ready', percent: 100 })
})

test('docs-only changes do not restart the watcher', () => {
  const plan = planUpdate({ before: 'abc', after: 'def', changed: ['README.md'], hasWatcher: true })
  expect(plan.restart).toBe(false)
  expect(plan.phases).toEqual([
    { phase: 'pulled', percent: 60 },
    { phase: 'ready', percent: 100 },
  ])
})
