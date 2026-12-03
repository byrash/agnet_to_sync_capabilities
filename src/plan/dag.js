function overlaps(a = [], b = []) {
  return a.some((path) => b.includes(path));
}

export function buildDag(capabilities, { projects = {}, buildOrder = [] } = {}) {
  const byId = new Map(capabilities.map((cap) => [cap.id, cap]));
  const hard = [];
  const soft = [];

  for (const cap of capabilities) {
    for (const ref of cap.refs ?? []) {
      if (byId.has(ref) && ref !== cap.id) hard.push({ from: ref, to: cap.id, kind: 'explicit' });
    }
    for (const other of capabilities) {
      if (other.id === cap.id || capabilities.indexOf(other) > capabilities.indexOf(cap)) continue;
      if (overlaps(cap.files, other.files)) soft.push({ from: other.id, to: cap.id, kind: 'shared-files' });
    }
    const rank = (name) => buildOrder.indexOf(name);
    for (const [name, spec] of Object.entries(projects)) {
      if (!(cap.projects ?? []).includes(name)) continue;
      for (const dep of spec.deps ?? []) {
        for (const other of capabilities) {
          if (other.id === cap.id || !(other.projects ?? []).includes(dep)) continue;
          if (rank(dep) < rank(name) && rank(dep) !== -1) hard.push({ from: other.id, to: cap.id, kind: 'build-order' });
        }
      }
    }
  }

  const edges = [...hard, ...soft];
  const indegree = new Map(capabilities.map((cap) => [cap.id, 0]));
  for (const edge of edges) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  const queue = capabilities.filter((cap) => indegree.get(cap.id) === 0).map((cap) => cap.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const edge of edges.filter((item) => item.from === id)) {
      indegree.set(edge.to, indegree.get(edge.to) - 1);
      if (indegree.get(edge.to) === 0) queue.push(edge.to);
    }
  }
  const cycles = capabilities.filter((cap) => !order.includes(cap.id)).map((cap) => cap.id);
  return { edges, hard, soft, order, cycles };
}
