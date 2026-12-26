/** Lógica pura de auto-scroll para poder probarla sin navegador. */

export const NEAR_BOTTOM_THRESHOLD = 80;

export function isNearBottom(metrics, threshold = NEAR_BOTTOM_THRESHOLD) {
  const scrollHeight = Number(metrics?.scrollHeight) || 0;
  const scrollTop = Number(metrics?.scrollTop) || 0;
  const clientHeight = Number(metrics?.clientHeight) || 0;
  return scrollHeight - scrollTop - clientHeight <= threshold;
}
