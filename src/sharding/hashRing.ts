/**
 * Consistent hashing with virtual nodes.
 *
 * Each shard is placed on a 32-bit ring at `vnodes` pseudo-random points. A key belongs to
 * the first shard point clockwise from hash(key). Adding a shard only takes over the arcs
 * just before its own points, so about 1/(N+1) of keys move, all of them to the new shard.
 * With `hash(key) % N` instead, about N/(N+1) of all keys would move.
 */
import { createHash } from 'node:crypto';

export function hash32(value: string): number {
  return createHash('md5').update(value).digest().readUInt32BE(0);
}

export class HashRing {
  private points: { hash: number; node: string }[] = [];
  private readonly nodeSet = new Set<string>();

  constructor(nodes: string[] = [], private readonly vnodes = 160) {
    for (const n of nodes) this.addNode(n);
  }

  get nodes(): string[] {
    return [...this.nodeSet];
  }

  addNode(node: string): void {
    if (this.nodeSet.has(node)) return;
    this.nodeSet.add(node);
    for (let i = 0; i < this.vnodes; i++) this.points.push({ hash: hash32(`${node}#${i}`), node });
    this.points.sort((a, b) => a.hash - b.hash || (a.node < b.node ? -1 : 1));
  }

  removeNode(node: string): void {
    if (!this.nodeSet.delete(node)) return;
    this.points = this.points.filter((p) => p.node !== node);
  }

  nodeFor(key: string): string {
    if (this.points.length === 0) throw new Error('hash ring has no nodes');
    const h = hash32(key);
    // Binary search for the first point with hash >= h; wrap around to the start of the ring.
    let lo = 0;
    let hi = this.points.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.points[mid].hash < h) lo = mid + 1;
      else hi = mid;
    }
    return this.points[lo === this.points.length ? 0 : lo].node;
  }
}
