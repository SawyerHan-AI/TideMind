/**
 * 更新频道读写。
 *
 * Setter 保存 config.toml 并刷新缓存,再触发 autoUpdater 重新读 channel。
 * 比让 renderer 走 config:update IPC + 再调 updater:reload-channel 两步少一次跳转,
 * 减少 channel 切换期间状态不一致的窗口。
 */

import { getConfig, persistConfigPatch } from '@server/config.js'
import { createLogger } from '@server/utils/logger.js'

const log = createLogger('updater-channel')

export type UpdateChannel = 'stable' | 'beta'

export function getUpdateChannel(): UpdateChannel {
  return getConfig().update?.channel ?? 'stable'
}

/** 快速连续切换时按请求顺序提交，失败不阻断下一次切换。 */
let setChannelInflight: Promise<void> = Promise.resolve()
export function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  const next = setChannelInflight.then(() => doSetUpdateChannel(channel))
  // chain 当前 inflight,不暴露错误中断后续调用
  setChannelInflight = next.catch(() => undefined)
  return next
}

function doSetUpdateChannel(channel: UpdateChannel): void {
  persistConfigPatch({ update: { channel } })
  log.info(`channel persisted → ${channel}`)
}
