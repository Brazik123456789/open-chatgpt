export const MEDIA_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export function validateLineage(value, now = Date.now()) {
  const bad = () => Object.assign(new Error('invalid or expired media lineage'), {status:400});
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.sourceId !== 'string' || !/^[\w:.-]{1,200}$/.test(value.sourceId) || !Number.isSafeInteger(value.receivedAt) || value.receivedAt <= 0 || value.receivedAt > now || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.receivedAt || value.expiresAt > value.receivedAt + MEDIA_TTL_MS || value.expiresAt <= now) throw bad();
  return {sourceId:value.sourceId,receivedAt:value.receivedAt,expiresAt:value.expiresAt};
}
