// The pinned DevTools bundle uses these methods on the project's older Node runtimes.
// Preload this file only in the upstream process and its heap analysis workers.
function defineMissing(target: object, name: string, value: unknown): void {
    if (!(name in target)) {
        Object.defineProperty(target, name, { value, configurable: true, writable: true })
    }
}

defineMissing(Set.prototype, 'intersection', function <T>(this: Set<T>, other: ReadonlySet<T>): Set<T> {
    const [smaller, larger] = this.size <= other.size ? [this, other] : [other, this]
    const result = new Set<T>()
    for (const value of smaller.keys()) {
        if (larger.has(value)) {
            result.add(value)
        }
    }
    return result
})

defineMissing(Set.prototype, 'union', function <T, U>(this: Set<T>, other: ReadonlySet<U>): Set<T | U> {
    const result = new Set<T | U>(this)
    for (const value of other.keys()) {
        result.add(value)
    }
    return result
})

defineMissing(Map.prototype, 'getOrInsertComputed', function <
    K,
    V,
>(this: Map<K, V>, key: K, compute: (key: K) => V): V {
    if (this.has(key)) {
        return this.get(key) as V
    }
    const value = compute(key)
    this.set(key, value)
    return value
})

defineMissing(Promise, 'withResolvers', function <T>(this: PromiseConstructor) {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new this<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
})
