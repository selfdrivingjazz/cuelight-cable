/** Spread a fleet's retries over the last fifth of each backoff window. */
export function retryDelay(ceilingMs: number) {
  return Math.floor(ceilingMs * (0.8 + 0.2 * Math.random()));
}
