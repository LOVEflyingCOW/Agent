export function roleOverlap(records, firstRole, secondRole) {
  const first = records.find((record) => record.role === firstRole);
  const second = records.find((record) => record.role === secondRole);
  if (
    !first ||
    !second ||
    first.endedAt === null ||
    second.endedAt === null
  ) {
    return 0;
  }
  return Math.max(
    0,
    Math.min(first.endedAt, second.endedAt) -
      Math.max(first.startedAt, second.startedAt),
  );
}

export function maxActiveByRole(records) {
  const active = {};
  const result = {};
  const sorted = records
    .flatMap((record) => [
      { role: record.role, at: record.startedAt, delta: 1 },
      {
        role: record.role,
        at: record.endedAt ?? Number.POSITIVE_INFINITY,
        delta: -1,
      },
    ])
    .sort((left, right) => left.at - right.at || right.delta - left.delta);
  for (const event of sorted) {
    active[event.role] = Math.max(0, (active[event.role] || 0) + event.delta);
    result[event.role] = Math.max(result[event.role] || 0, active[event.role]);
  }
  return result;
}

export function countBy(records, key) {
  return records.reduce((result, record) => {
    const value = String(record[key] || "unknown");
    result[value] = (result[value] || 0) + 1;
    return result;
  }, {});
}
