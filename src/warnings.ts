/**
 * 警告を作る（{@link SyncWarning}）。
 *
 * @module warnings
 * @internal
 */
import { SyncWarning, SyncWarningCode } from './types'

/** 警告を1つ作る。`detail` が無ければ欄を作らない */
export function warning(
  code: SyncWarningCode,
  message: string,
  detail?: Record<string, unknown>
): SyncWarning {
  return detail === undefined ? { code, message } : { code, message, detail }
}
