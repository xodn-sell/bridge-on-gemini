// Currency helper with intentional rounding bug (truncates via Math.floor instead of rounding to 2 decimals)
export function toCents(amount) {
  return Math.floor(amount * 100);
}

export function fromCents(cents) {
  return Number((cents / 100).toFixed(2));
}
