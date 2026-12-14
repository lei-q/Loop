/**
 * 模型服务的错误措辞识别。放在 shared：模型路由要据此不重试，失败归因要据此写明原因，
 * 两边都依赖它，但彼此不能互相依赖（evolution 只读轨迹，不碰 models）。
 */

/** 服务商报额度 / 余额用尽的措辞（国内外常见写法）；限流（429）不算：那是稍后能恢复的。 */
export const QUOTA_EXHAUSTED = /pool_empty|余额不足|欠费|insufficient[_ ]quota|exceeded your (current )?quota|budget has been exceeded|\b402\b|payment required|积分.{0,6}(不足|用尽|耗尽)/i;
