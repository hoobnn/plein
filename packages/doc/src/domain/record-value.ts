export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 递归冻结已独立于 Y.Map 的记录副本。 */
export function freezeRecordValue<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeRecordValue(child)
    Object.freeze(value)
  }
  return value
}
