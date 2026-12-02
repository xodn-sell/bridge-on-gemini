const FIELDS = [
  { name: "minute", min: 0, max: 59, inputMax: 59, mapSevenToZero: false },
  { name: "hour", min: 0, max: 23, inputMax: 23, mapSevenToZero: false },
  { name: "dayOfMonth", min: 1, max: 31, inputMax: 31, mapSevenToZero: false },
  { name: "month", min: 1, max: 12, inputMax: 12, mapSevenToZero: false },
  { name: "dayOfWeek", min: 0, max: 6, inputMax: 7, mapSevenToZero: true },
];

function parseStrictInt(str) {
  if (!/^-?\d+$/.test(str)) {
    return NaN;
  }
  return Number(str);
}

function parseField(raw, spec) {
  const { name, min, max, inputMax, mapSevenToZero } = spec;
  const values = new Set();

  for (const part of raw.split(",")) {
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new RangeError(`Invalid syntax "${part}" in ${name} field`);
    }

    const [rangePart, stepPart] = slashParts;
    let step = 1;
    if (stepPart !== undefined) {
      step = parseStrictInt(stepPart);
      if (Number.isNaN(step) || step <= 0) {
        throw new RangeError(`Invalid step "${stepPart}" in ${name} field`);
      }
    }

    let start;
    let end;

    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const dashParts = rangePart.split("-");
      if (dashParts.length !== 2) {
        throw new RangeError(`Invalid range "${rangePart}" in ${name} field`);
      }
      start = parseStrictInt(dashParts[0]);
      end = parseStrictInt(dashParts[1]);
      if (Number.isNaN(start) || Number.isNaN(end)) {
        throw new RangeError(`Invalid range "${rangePart}" in ${name} field`);
      }
      if (start < min || start > inputMax || end < min || end > inputMax) {
        throw new RangeError(`Value out of range in "${rangePart}" for ${name} field`);
      }
      if (start > end) {
        throw new RangeError(`Invalid range "${rangePart}" (start > end) in ${name} field`);
      }
    } else {
      const val = parseStrictInt(rangePart);
      if (Number.isNaN(val) || val < min || val > inputMax) {
        throw new RangeError(`Value "${rangePart}" out of range for ${name} field`);
      }
      if (stepPart !== undefined) {
        start = mapSevenToZero && val === 7 ? 0 : val;
        end = max;
      } else {
        start = val;
        end = val;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  return Array.from(values).sort((a, b) => a - b);
}

export function parseCron(expr) {
  if (typeof expr !== "string") {
    throw new Error("Cron expression must be a string");
  }

  const trimmed = expr.trim();
  const parts = trimmed === "" ? [] : trimmed.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Expected 5 cron fields, got ${parts.length}`);
  }

  const result = {};
  for (let i = 0; i < FIELDS.length; i++) {
    result[FIELDS[i].name] = parseField(parts[i], FIELDS[i]);
  }
  return result;
}

export function matchesCron(expr, date) {
  const parsed = parseCron(expr);
  return (
    parsed.minute.includes(date.getUTCMinutes()) &&
    parsed.hour.includes(date.getUTCHours()) &&
    parsed.dayOfMonth.includes(date.getUTCDate()) &&
    parsed.month.includes(date.getUTCMonth() + 1) &&
    parsed.dayOfWeek.includes(date.getUTCDay())
  );
}
