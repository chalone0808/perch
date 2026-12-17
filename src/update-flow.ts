// The decision half of `perch update`: which checkpoints to report and whether a watcher restart
// is needed. Pulling is kept out so both terminal and phone-triggered updates can share the rules
// and tests can exercise every terminal state without a real repository.
export interface UpdatePhase {
  phase: 'pulled' | 'restarting' | 'ready'
  percent: number
}

export interface UpdatePlan {
  phases: UpdatePhase[]
  restart: boolean
  upToDate: boolean
}

export function planUpdate(opts: {
  before: string
  after: string
  changed: string[]
  hasWatcher: boolean
}): UpdatePlan {
  // Every started update ends in a terminal checkpoint, including one that pulled nothing.
  if (opts.before && opts.before === opts.after) {
    return { phases: [{ phase: 'ready', percent: 100 }], restart: false, upToDate: true }
  }
  const restart = opts.hasWatcher && opts.changed.some((file) => file.endsWith('.ts'))
  return {
    phases: restart
      ? [{ phase: 'pulled', percent: 60 }, { phase: 'restarting', percent: 75 }]
      : [{ phase: 'pulled', percent: 60 }, { phase: 'ready', percent: 100 }],
    restart,
    upToDate: false,
  }
}
