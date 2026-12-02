// Selector helper: should memoize derived values by shallow equality of input selector results
export function createSelector(inputSelectors, combiner) {
  // BUG: recomputes every single time without memoization
  return (state) => {
    const args = inputSelectors.map((sel) => sel(state));
    return combiner(...args);
  };
}
