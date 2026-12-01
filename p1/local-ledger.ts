// The current preview can start with an accepted ledger. Its first write and
// every subsequent commit go to its own key, leaving the accepted ledger intact.
type Store = Pick<Storage, 'getItem' | 'setItem'>
export function revisionStorage(storage: Store): Store {
  return {
    getItem: key => storage.getItem(key + ':review') ?? storage.getItem(key),
    setItem: (key, value) => storage.setItem(key + ':review', value),
  }
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}
