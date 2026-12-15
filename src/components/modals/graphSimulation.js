// Lightweight Barnes-Hut quadtree for O(N log N) repulsion on large vaults.
class QuadNode {
  constructor(x0, y0, size) {
    this.x0 = x0;
    this.y0 = y0;
    this.size = size;
    this.mass = 0;
    this.cx = 0;
    this.cy = 0;
    this.body = null;
    this.children = null;
  }

  insert(body, depth = 0) {
    if (this.mass === 0) {
      this.body = body;
      this.mass = 1;
      this.cx = body.x;
      this.cy = body.y;
      return;
    }

    if (depth >= 18) {
      const m = this.mass + 1;
      this.cx = (this.cx * this.mass + body.x) / m;
      this.cy = (this.cy * this.mass + body.y) / m;
      this.mass = m;
      return;
    }

    if (!this.children) {
      const half = this.size / 2;
      this.children = [
        new QuadNode(this.x0, this.y0, half),
        new QuadNode(this.x0 + half, this.y0, half),
        new QuadNode(this.x0, this.y0 + half, half),
        new QuadNode(this.x0 + half, this.y0 + half, half),
      ];
      const existing = this.body;
      this.body = null;
      this.insertIntoChild(existing, depth + 1);
    }

    this.insertIntoChild(body, depth + 1);
    const m = this.mass + 1;
    this.cx = (this.cx * this.mass + body.x) / m;
    this.cy = (this.cy * this.mass + body.y) / m;
    this.mass = m;
  }

  insertIntoChild(body, depth) {
    const midX = this.x0 + this.size / 2;
    const midY = this.y0 + this.size / 2;
    const idx = (body.x >= midX ? 1 : 0) + (body.y >= midY ? 2 : 0);
    this.children[idx].insert(body, depth);
  }
}

const buildQuadtree = (nodes) => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x > maxX) maxX = n.x;
    if (n.y > maxY) maxY = n.y;
  }
  const size = Math.max(maxX - minX, maxY - minY, 1) + 2;
  const root = new QuadNode(minX - 1, minY - 1, size);
  for (let i = 0; i < nodes.length; i++) {
    root.insert(nodes[i], 0);
  }
  return root;
};

const applyBarnesHutForce = (quad, node, repulsion, alpha, thetaSq) => {
  if (quad.mass === 0 || quad.body === node) return;
  let dx = quad.cx - node.x;
  let dy = quad.cy - node.y;
  let distSq = dx * dx + dy * dy;

  if (!quad.children || (quad.size * quad.size) / Math.max(distSq, 1) < thetaSq) {
    if (distSq < 1) {
      dx = Math.random() - 0.5;
      dy = Math.random() - 0.5;
      distSq = 1;
    }
    const dist = Math.sqrt(distSq);
    const force = (repulsion * quad.mass * alpha) / distSq;
    node.vx -= (dx / dist) * force;
    node.vy -= (dy / dist) * force;
    return;
  }

  for (let i = 0; i < 4; i++) {
    if (quad.children[i].mass > 0) {
      applyBarnesHutForce(quad.children[i], node, repulsion, alpha, thetaSq);
    }
  }
};

/**
 * An incremental force-directed layout for the note graph.
 *
 * Uses exact pairwise repulsion for small graphs (<= 80 nodes) and switches
 * automatically to a Barnes-Hut quadtree (O(N log N)) + spatial hash grid for
 * overlap relaxation (O(N)) on larger vaults so thousands of notes stay smooth.
 */
export const createSimulation = (notes, width, height) => {
  const count = notes.length;
  if (count === 0) return { nodes: [], edges: [], step: () => {} };

  const cx = width / 2;
  const cy = height / 2;
  const initRadius = Math.min(width, height) * 0.32;

  const nodes = notes.map((note, i) => {
    // Golden-angle placement rather than an even ring: an even ring is a
    // symmetric starting state, and symmetric states unfold symmetrically —
    // into another ring, instead of into clusters.
    const angle = i * 2.399963;
    const r = initRadius * Math.sqrt((i + 0.5) / count);
    return {
      ...note,
      x: cx + r * Math.cos(angle),
      y: cy + r * Math.sin(angle),
      vx: 0,
      vy: 0,
      degree: 0,
      fx: null, // set while a pointer is holding this node
      fy: null,
    };
  });

  const nodesByKey = new Map();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.linkKey && !nodesByKey.has(node.linkKey)) {
      nodesByKey.set(node.linkKey, node);
    }
    // Also index Obsidian frontmatter aliases so alias links appear in the graph
    const aliases = node.aliases;
    if (Array.isArray(aliases)) {
      for (let a = 0; a < aliases.length; a++) {
        const ak = String(aliases[a] || "")
          .trim()
          .toLowerCase();
        if (ak && !nodesByKey.has(ak)) nodesByKey.set(ak, node);
      }
    }
  }

  const edges = [];
  const pairs = new Set();

  nodes.forEach((node) => {
    node.links.forEach((link) => {
      const target = nodesByKey.get(link.key);
      if (!target || target.id === node.id) return;
      const pairKey = node.id < target.id ? `${node.id}\0${target.id}` : `${target.id}\0${node.id}`;
      if (pairs.has(pairKey)) return;
      pairs.add(pairKey);
      edges.push({ source: node, target });
      node.degree += 1;
      target.degree += 1;
    });
  });

  const REPULSION = 2600;
  const ATTRACTION = 0.02;
  const IDEAL_LENGTH = 130;
  const CENTER_GRAVITY = 0.012;
  const DAMPING = 0.82;
  const MIN_DIST = 34;
  const THETA_SQ = 0.64; // theta = 0.8

  const step = (alpha) => {
    if (count <= 80) {
      for (let i = 0; i < count; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < count; j++) {
          const b = nodes[j];
          let dx = b.x - a.x;
          let dy = b.y - a.y;
          let distSq = dx * dx + dy * dy;
          if (distSq < 1) {
            dx = Math.random() - 0.5;
            dy = Math.random() - 0.5;
            distSq = 1;
          }
          const dist = Math.sqrt(distSq);
          const force = (REPULSION * alpha) / distSq;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }
    } else {
      // O(N log N) Barnes-Hut quadtree repulsion
      const tree = buildQuadtree(nodes);
      for (let i = 0; i < count; i++) {
        applyBarnesHutForce(tree, nodes[i], REPULSION, alpha, THETA_SQ);
      }
    }

    for (let i = 0; i < edges.length; i++) {
      const { source, target } = edges[i];
      const dx = target.x - source.x;
      const dy = target.y - source.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const stiffness = ATTRACTION / Math.max(1, Math.min(source.degree, target.degree) || 1);
      const force = stiffness * (dist - IDEAL_LENGTH) * alpha;
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      source.vx += fx;
      source.vy += fy;
      target.vx -= fx;
      target.vy -= fy;
    }

    for (let i = 0; i < count; i++) {
      const node = nodes[i];

      if (node.fx !== null) {
        node.x = node.fx;
        node.y = node.fy;
        node.vx = 0;
        node.vy = 0;
        continue;
      }

      node.vx += (cx - node.x) * CENTER_GRAVITY * alpha;
      node.vy += (cy - node.y) * CENTER_GRAVITY * alpha;
      node.vx *= DAMPING;
      node.vy *= DAMPING;
      node.x += node.vx;
      node.y += node.vy;
    }

    // Spatial hash grid overlap relaxation: O(N) instead of O(N^2)
    const grid = new Map();
    for (let i = 0; i < count; i++) {
      const n = nodes[i];
      const gx = Math.floor(n.x / MIN_DIST);
      const gy = Math.floor(n.y / MIN_DIST);
      const key = `${gx},${gy}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }

    for (let i = 0; i < count; i++) {
      const a = nodes[i];
      const gx = Math.floor(a.x / MIN_DIST);
      const gy = Math.floor(a.y / MIN_DIST);
      for (let oxCell = -1; oxCell <= 1; oxCell++) {
        for (let oyCell = -1; oyCell <= 1; oyCell++) {
          const bucket = grid.get(`${gx + oxCell},${gy + oyCell}`);
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const j = bucket[k];
            if (j <= i) continue;
            const b = nodes[j];
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            const distSq = dx * dx + dy * dy;
            if (distSq >= MIN_DIST * MIN_DIST) continue;
            let dist = Math.sqrt(distSq);
            if (dist < 1) {
              dx = Math.random() - 0.5;
              dy = Math.random() - 0.5;
              dist = 1;
            }
            const overlap = (MIN_DIST - dist) / 2;
            const ox = (dx / dist) * overlap;
            const oy = (dy / dist) * overlap;
            if (a.fx === null) {
              a.x -= ox;
              a.y -= oy;
            }
            if (b.fx === null) {
              b.x += ox;
              b.y += oy;
            }
          }
        }
      }
    }
  };

  // Adaptive synchronous warm-up: fast open even on 2,000+ node Obsidian vaults.
  const warmupSteps = count > 400 ? 12 : 24;
  for (let i = 0; i < warmupSteps; i++) step(1);

  return { nodes, edges, step };
};

/** Tight bounds around every node, including its drawn radius. */
export const graphBounds = (nodes, radiusOf) => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  nodes.forEach((node) => {
    const r = radiusOf(node);
    minX = Math.min(minX, node.x - r);
    minY = Math.min(minY, node.y - r);
    maxX = Math.max(maxX, node.x + r);
    maxY = Math.max(maxY, node.y + r);
  });

  return { minX, minY, maxX, maxY };
};
