const tails = new Map()

export function withAliasLock(alias, fn) {
  const previous = tails.get(alias) ?? Promise.resolve()
  const run = previous.then(() => fn())
  const tail = run.catch(() => {})
  tails.set(alias, tail)
  tail.then(() => {
    if (tails.get(alias) === tail) tails.delete(alias)
  })
  return run
}
