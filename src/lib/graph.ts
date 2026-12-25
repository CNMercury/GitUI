import type { Commit } from '../types';

export interface GraphEdge {
  fromRow: number;
  toRow: number;
  fromLane: number;
  toLane: number;
  parentIndex: number;
  colorIndex: number;
}

export interface GraphLayout {
  lanes: number[];
  edges: GraphEdge[];
  maxLane: number;
}

export function layoutGraph(commits: Commit[]): GraphLayout {
  const index = new Map<string, number>();
  commits.forEach((commit, i) => index.set(commit.hash, i));
  const lanes: Array<string | null> = [];
  const rows = new Array<number>(commits.length).fill(0);
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i];
    let lane = lanes.indexOf(commit.hash);
    if (lane === -1) {
      lane = lanes.indexOf(null);
      if (lane === -1) { lane = lanes.length; lanes.push(null); }
      lanes[lane] = commit.hash;
    }
    rows[i] = lane;
    lanes[lane] = null;
    const parents = commit.parents.filter((parent) => index.has(parent));
    if (parents.length > 0) {
      const first = parents[0];
      if (lanes.indexOf(first) === -1) lanes[lane] = first;
      for (let p = 1; p < parents.length; p++) {
        const parent = parents[p];
        if (lanes.indexOf(parent) !== -1) continue;
        const free = lanes.indexOf(null);
        if (free === -1) lanes.push(parent); else lanes[free] = parent;
      }
    }
  }
  const edges: GraphEdge[] = [];
  for (let i = 0; i < commits.length; i++) {
    const parents = commits[i].parents;
    for (let p = 0; p < parents.length; p++) {
      const j = index.get(parents[p]);
      if (j === undefined || j <= i) continue;
      edges.push({ fromRow: i, toRow: j, fromLane: rows[i], toLane: rows[j], parentIndex: p, colorIndex: rows[j] });
    }
  }
  return { lanes: rows, edges, maxLane: rows.length ? Math.max(...rows) : 0 };
}

export function flatLayout(count: number): GraphLayout {
  return { lanes: new Array<number>(count).fill(0), edges: [], maxLane: 0 };
}
