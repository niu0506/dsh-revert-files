/**
 * 宿主侧纯格式化函数。目前只有字节数的人读化，供删除会话的确认卡片使用。
 */

/** 一个人类可读的字节数；不是有效值时为 undefined。 */
export const formatBytes = (bytes) => {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};
