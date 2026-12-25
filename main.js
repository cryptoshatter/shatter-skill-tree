"use strict";
/* 技能树：把“大类”“技能”文件夹里的笔记画成一棵树。点击知识点时，只改笔记里那一处状态。不联网。 */
const { Plugin, ItemView, MarkdownView, MarkdownRenderer, Notice, debounce, setIcon, parseYaml } = require("obsidian");
const { Decoration, MatchDecorator, ViewPlugin } = require("@codemirror/view");
const { Prec } = require("@codemirror/state");

const VIEW_TYPE = "skill-tree-view";
const TOPIC_VIEW = "skill-tree-topic-view";
const CATEGORY_DIR = "大类";
const SKILL_DIR = "技能";
const ROOT_NAME = "技能树";
const NO_CATEGORY = "未归类";
const STATES = ["掌握", "熟悉", "未学"];
const STATE_CLASS = { 掌握: "is-known", 熟悉: "is-familiar", 未学: "is-new" };

/* ---------- 读笔记 ---------- */

function cleanName(raw) {
  return raw
    .replace(/<[^>]+>/g, "")
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!<>|~])/g, "$1")
    .trim();
}

function parseItem(raw) {
  let text = raw.replace(/^\[.\]\s+/, "");
  let state = "未学";
  const legacy = text.match(/<span class="(掌握|熟悉|未学)">/);
  if (legacy) state = legacy[1];
  text = text.replace(/(^|\s)#(掌握|熟悉|未学)(?=\s|$)/g, (_, sp, s) => {
    state = s;
    return sp;
  });
  const name = cleanName(text.replace(/\s+\^[\w-]+\s*$/, ""));
  return name ? { name, state } : null;
}

function linkName(value) {
  const v = Array.isArray(value) ? value.flat(3)[0] : value;
  if (typeof v !== "string") return "";
  const m = v.match(/\[\[([^\]|#]+)/);
  return (m ? m[1] : v).split("/").pop().trim();
}

function splitFrontmatter(text, yaml) {
  const body = text.replace(/\r\n/g, "\n");
  const fm = body.match(/^---\n([\s\S]*?)\n?---(?:\n|$)/);
  if (!fm) return { front: {}, body, offset: 0 };
  let front = {};
  try {
    front = yaml(fm[1]) || {};
  } catch (e) {
    front = {}; // 属性正在编辑、还不完整时，先当作没有
  }
  return { front, body: body.slice(fm[0].length), offset: fm[0].split("\n").length - 1 };
}

/* 按二级标题分段，每段里顶格的列表项是知识点；缩进的列表项当作笔记，不算 */
function parseSections({ body, offset }) {
  const sections = [{ heading: "", items: [] }];
  let fenced = false;
  for (const [i, line] of body.split("\n").entries()) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const h = line.match(/^##\s+(.+?)\s*#*\s*$/);
    if (h) {
      sections.push({ heading: h[1], items: [] });
      continue;
    }
    const li = line.match(/^[-*+]\s+(.+)$/);
    const item = li && parseItem(li[1]);
    if (item) sections[sections.length - 1].items.push({ ...item, line: offset + i, key: lineKey(line) });
  }
  return sections;
}

const byName = (a, b) => a.localeCompare(b, "zh", { numeric: true });
/* “03 运算符”显示为“运算符”，编号只用来排序 */
const topicName = (basename) => basename.replace(/^\d{1,3}[\s.、_-]+(?=\S)/, "");

/*
 * files: [{ path, text }]，都在“技能”文件夹里。
 * 技能/Python/ 是一项技能：Python.md 是主笔记，其他每篇笔记是一个主题。
 * 直接放在“技能”下的单篇笔记也算一项技能，用二级标题分主题。
 */
function parseSkills(files, yaml) {
  const groups = new Map();
  for (const f of files) {
    const parts = f.path.slice(SKILL_DIR.length + 1).replace(/\.md$/, "").split("/");
    const name = parts[0];
    if (!groups.has(name)) groups.set(name, { name, main: null, notes: [] });
    const g = groups.get(name);
    const isMain = parts.length === 1 || (parts.length === 2 && parts[1] === name);
    if (isMain && !g.main) g.main = f;
    else g.notes.push({ ...f, basename: parts[parts.length - 1] });
  }
  return [...groups.values()].sort((a, b) => byName(a.name, b.name)).map(({ name, main, notes }) => {
    const parsed = splitFrontmatter(main ? main.text : "", yaml);
    const { front } = parsed;
    const path = main ? main.path : null;
    const topics = parseSections(parsed)
      .filter((s) => s.items.length)
      .map((s) => ({ name: s.heading ? cleanName(s.heading) : name, direct: !s.heading, path, heading: s.heading, items: s.items }));
    if (main && !topics.length && !notes.length) topics.push({ name, direct: true, path, heading: "", items: [] });
    notes.sort((a, b) => byName(a.basename, b.basename));
    // 主题笔记里，第一个二级标题之前的列表项才是知识点，后面留给用户写笔记
    for (const n of notes) topics.push({ name: topicName(n.basename), path: n.path, heading: "", items: parseSections(splitFrontmatter(n.text, yaml))[0].items });
    const state = STATES.find((s) => String(front["状态"] ?? "").includes(s)) || "未学";
    return { name, path, category: linkName(front["大类"]) || NO_CATEGORY, state, topics };
  });
}

function buildModel(categoryFiles, skills) {
  const map = new Map(categoryFiles.map((c) => [c.name, { name: c.name, path: c.path, skills: [] }]));
  for (const s of skills) {
    if (!map.has(s.category)) map.set(s.category, { name: s.category, path: null, skills: [] });
    map.get(s.category).skills.push(s);
  }
  return [...map.values()];
}

/* ---------- 收起与展开 ---------- */

const pointCount = (skill) => skill.topics.reduce((n, t) => n + t.items.length, 0);

/* 知识点最多的技能，长成树冠 */
function findMain(model) {
  let main = null;
  for (const cat of model) for (const k of cat.skills) if (k.topics.length && (!main || pointCount(k) > pointCount(main.skill))) main = { cat, skill: k };
  return main;
}

/* 只有主题可以展开和收起。大类和技能始终显示。 */
const topicStateKey = (path, heading, name) => JSON.stringify([path, heading || "", name]);

function applyFolds(model, saved, states = {}) {
  for (const cat of model) for (const skill of cat.skills) {
    for (const topic of skill.topics) {
      topic.state = states[topicStateKey(topic.path, topic.heading, topic.name)] || "未学";
      if (!topic.direct && topic.items.length) {
        const key = "topic:" + JSON.stringify([topic.path, topic.heading, topic.name]);
        topic.fold = { key, open: saved[key] ?? true };
      }
    }
  }
  return model;
}

const isOpen = (x) => x.fold?.open !== false;

/* ---------- 写状态 ---------- */

const TAG = /(^|\s)#(掌握|熟悉|未学)(?=\s|$)/g;
const LEGACY = /(<span class=")(掌握|熟悉|未学)(">)/;
const nextState = (state) => ({ 未学: "掌握", 掌握: "熟悉", 熟悉: "未学" })[state];

/* 去掉状态之后的内容，用来在笔记变动后认出同一行 */
function lineKey(line) {
  return line.replace(TAG, "").replace(LEGACY, "$1$3").trimEnd();
}

/* 只换这一行里的状态；没写标签就补在末尾（块 ID 之前） */
function toggleLine(line) {
  const next = nextState(parseItem(line.replace(/^[-*+]\s+/, "")).state);
  const tags = [...line.matchAll(TAG)];
  if (tags.length) {
    const last = tags[tags.length - 1];
    const at = last.index + last[1].length;
    return line.slice(0, at) + "#" + next + line.slice(at + 1 + last[2].length);
  }
  if (LEGACY.test(line)) return line.replace(LEGACY, `$1${next}$3`);
  const [, text, tail] = line.match(/^(.*?)((?:\s+\^[\w-]+)?\s*)$/);
  return `${text} #${next}${tail}`;
}

/* 在整篇笔记里切换一个知识点；找不到或分不清是哪一行时返回 null */
function toggleItem(text, { line, key }) {
  const lines = text.split("\n");
  const bare = (l) => lineKey(l.replace(/\r$/, ""));
  let at = line;
  if (lines[at] === undefined || bare(lines[at]) !== key) {
    const same = lines.flatMap((l, i) => (bare(l) === key ? [i] : []));
    if (same.length !== 1) return null;
    at = same[0];
  }
  const cr = lines[at].endsWith("\r") ? "\r" : "";
  lines[at] = toggleLine(cr ? lines[at].slice(0, -1) : lines[at]) + cr;
  return lines.join("\n");
}

/* 切换笔记属性里的“状态” */
function toggleProperty(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(eol);
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) return ["---", "状态: 熟悉", "---", text].join(eol);
  const at = lines.findIndex((l, i) => i > 0 && i < end && /^状态\s*:/.test(l));
  if (at < 0) {
    lines.splice(end, 0, "状态: 熟悉");
    return lines.join(eol);
  }
  // 值可能写在同一行，也可能是下面的列表
  let stop = at + 1;
  while (stop < end && /^\s*-\s/.test(lines[stop])) stop++;
  for (let i = at; i < stop; i++) {
    const state = STATES.find((s) => lines[i].includes(s));
    if (state) {
      lines[i] = lines[i].replace(state, nextState(state));
      return lines.join(eol);
    }
  }
  lines.splice(at, stop - at, "状态: 熟悉");
  return lines.join(eol);
}

/* ---------- 排布：坐标都是节点中心 ---------- */

const FONT = { leaf: 32, skillLeaf: 34, topic: 36, branch: 40, category: 48, skill: 60, root: 72 };
const LEAF_H = 60;
const LEAF_STEP = 71;
const HOLD_MS = 500;

function limb(p0, c0, c1, p1, w0, w1, n = 28) {
  const left = [];
  const right = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    const at = (d) => u ** 3 * p0[d] + 3 * u * u * t * c0[d] + 3 * u * t * t * c1[d] + t ** 3 * p1[d];
    const slope = (d) => 3 * u * u * (c0[d] - p0[d]) + 6 * u * t * (c1[d] - c0[d]) + 3 * t * t * (p1[d] - c1[d]);
    const dx = slope(0);
    const dy = slope(1);
    const l = Math.hypot(dx, dy) || 1;
    const w = (w0 + (w1 - w0) * t ** 0.7) / 2;
    left.push([at(0) - (dy / l) * w, at(1) + (dx / l) * w]);
    right.push([at(0) + (dy / l) * w, at(1) - (dx / l) * w]);
  }
  return "M" + left.concat(right.reverse()).map((p) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("L") + "Z";
}

function twig(a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return `M${a[0].toFixed(1)} ${a[1].toFixed(1)}Q${(a[0] + dx * 0.55).toFixed(1)} ${(a[1] + dy * 0.15).toFixed(1)} ${b[0].toFixed(1)} ${b[1].toFixed(1)}`;
}

function boundsOf(nodes) {
  return nodes.reduce(
    (b, n) => ({
      x0: Math.min(b.x0, n.x - n.w / 2),
      x1: Math.max(b.x1, n.x + n.w / 2),
      y0: Math.min(b.y0, n.y - n.h / 2),
      y1: Math.max(b.y1, n.y + n.h / 2),
    }),
    { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity }
  );
}

const itemToggle = (topic, item) => (topic.path ? {
  path: topic.path, line: item.line, key: item.key, name: item.name, topic: topic.name, heading: topic.heading
} : null);

/* 一个主题和它的知识点，作为整体移动；主题在 (0, 0) */
function topicBlock(topic, angle, measure) {
  const link = topic.path ? { path: topic.path, heading: topic.heading } : null;
  const root = { kind: "topic", text: topic.name, x: 0, y: 0, w: measure(topic.name + (topic.fold && !topic.fold.open ? " · " + topic.items.length : ""), FONT.topic) + 44, h: 76, link, fold: topic.fold, state: topic.state, itemCount: topic.items.length };
  const leaves = (isOpen(topic) ? topic.items : []).map((it) => ({ kind: "leaf", text: it.name, state: it.state, x: 0, y: 0, w: measure(it.name, FONT.leaf) + 40, h: LEAF_H, link, toggle: itemToggle(topic, it) }));
  const side = Math.cos(angle) > 0 ? 1 : -1;
  if (Math.abs(Math.cos(angle)) > 0.5) {
    // 两侧：知识点在外侧排成弧形，超过 8 个分多列
    let edge = root.w / 2 + 44;
    for (let c = 0; c < leaves.length; c += 8) {
      const col = leaves.slice(c, c + 8);
      const half = (col.length - 1) / 2;
      let far = edge;
      col.forEach((n, j) => {
        const v = j - half;
        const bulge = col.length > 2 ? 46 * (1 - (v / half) ** 2) : 20;
        n.x = side * (edge + bulge + n.w / 2);
        n.y = v * LEAF_STEP;
        far = Math.max(far, edge + bulge + n.w);
      });
      edge = far + 24;
    }
  } else {
    // 上方：知识点在主题上面一层层展开
    const perRow = leaves.length > 8 ? 3 : 2;
    let row = 0;
    for (let i = 0; i < leaves.length; row++) {
      const cells = leaves.slice(i, i + (leaves.length === 3 ? 3 : perRow));
      i += cells.length;
      const total = cells.reduce((s, n) => s + n.w, 0) + 24 * (cells.length - 1);
      let x = -total / 2 + (cells.length > 1 ? (row % 2 ? 26 : -14) : 0);
      for (const n of cells) {
        n.x = x + n.w / 2;
        n.y = -106 - row * LEAF_STEP;
        x += n.w + 24;
      }
    }
  }
  const nodes = [root, ...leaves];
  return { root, leaves, nodes, box: boundsOf(nodes), angle };
}

/* 一项技能的树冠；技能在 (0, 0) */
function layoutCrown(skill, measure) {
  const size = 250;
  const textW = measure(skill.name, FONT.skill);
  const hub = { kind: "skill", text: skill.name, x: 0, y: 0, w: size, h: size, font: Math.min(FONT.skill, (FONT.skill * 205) / textW), link: skill.path ? { path: skill.path, heading: "" } : null };
  const topics = skill.topics;
  const count = topics.reduce((s, t) => s + t.items.length, 0);
  const scale = Math.min(1.8, Math.max(0.5, Math.sqrt(count / 60)));
  const RX = 860 * scale;
  const RY = 760 * scale;
  const total = topics.reduce((s, t) => s + 1.6 + t.items.length, 0);
  let acc = 0;
  const blocks = topics.map((t, i) => {
    const weight = 1.6 + t.items.length;
    const angle = ((196 - (212 * (acc + weight / 2)) / total) * Math.PI) / 180;
    acc += weight;
    const b = topicBlock(t, angle, measure);
    const r = i % 2 ? 0.56 : 1;
    b.home = [RX * r * Math.cos(angle) * 0.8, -RY * r * Math.sin(angle) * 0.8];
    b.pos = b.home.slice();
    return b;
  });

  // 簇与簇互相推开，同时被拉向树冠上的位置
  const walls = [
    { pos: [0, 0], box: { x0: -165, x1: 165, y0: -165, y1: 165 } },
    { pos: [0, 0], box: { x0: -220, x1: 220, y0: 165, y1: 6000 } },
  ];
  const gap = 38;
  const push = (a, b, fixed) => {
    const w = Math.min(a.pos[0] + a.box.x1, b.pos[0] + b.box.x1) - Math.max(a.pos[0] + a.box.x0, b.pos[0] + b.box.x0) + gap;
    const h = Math.min(a.pos[1] + a.box.y1, b.pos[1] + b.box.y1) - Math.max(a.pos[1] + a.box.y0, b.pos[1] + b.box.y0) + gap;
    if (w <= 0.01 || h <= 0.01) return false;
    const d = h < w ? 1 : 0;
    const mid = (n) => n.pos[d] + (d ? n.box.y0 + n.box.y1 : n.box.x0 + n.box.x1) / 2;
    const s = (mid(a) >= mid(b) ? 1 : -1) * (d ? h : w) * (fixed ? 1 : 0.5);
    a.pos[d] += s;
    if (!fixed) b.pos[d] -= s;
    return true;
  };
  const cooling = 2500;
  for (let step = 0; step < cooling * 4; step++) {
    const cool = Math.max(0, 1 - step / cooling);
    let moved = cool > 0;
    for (const b of blocks) for (const d of [0, 1]) b.pos[d] += (b.home[d] - b.pos[d]) * 0.012 * cool;
    for (let i = 0; i < blocks.length; i++) {
      for (let j = i + 1; j < blocks.length; j++) moved = push(blocks[i], blocks[j], false) || moved;
      for (const w of walls) moved = push(blocks[i], w, true) || moved;
    }
    if (!moved) break;
  }

  const nodes = [hub];
  const wood = [];
  const twigs = [];
  for (const b of blocks) for (const n of b.nodes) {
    n.x += b.pos[0];
    n.y += b.pos[1];
    nodes.push(n);
  }
  // 相邻主题共用主枝，各主题保留独立的分枝
  const groups = [];
  for (let i = 0; i < blocks.length; i += 2) groups.push(blocks.slice(i, i + 2));
  if (groups.length > 1 && groups[groups.length - 1].length === 1) {
    const last = groups.pop();
    groups[groups.length - 1].push(...last);
  }
  for (const g of groups) {
    const a = g.reduce((s, b) => s + b.angle, 0) / g.length;
    const J = [250 * Math.cos(a), -250 * Math.sin(a)];
    wood.push(limb([0, 40], [60 * Math.cos(a), -40], [J[0] * 0.6, J[1] * 0.6], J, 52, 26));
    for (const b of g) {
      const P = [b.root.x, b.root.y];
      const d = Math.hypot(P[0] - J[0], P[1] - J[1]);
      wood.push(limb(J, [J[0] + d * 0.4 * Math.cos(a), J[1] - d * 0.4 * Math.sin(a)], [P[0] - d * 0.35 * Math.cos(b.angle), P[1] + d * 0.35 * Math.sin(b.angle)], P, 24, 9));
      for (const n of b.leaves) twigs.push(twig(P, [n.x, n.y]));
    }
  }
  return { nodes, wood, twigs, hub };
}

function shiftPath(d, dx, dy) {
  let i = 0;
  return d.replace(/-?\d+(?:\.\d+)?/g, (v) => (Number(v) + (i++ % 2 ? dy : dx)).toFixed(1));
}

/*
 * 侧枝：大类节点在 (0, 0)，往外依次是技能、主题、知识点。
 * dir 是朝向（-1 左，1 右），cols 是一行最多放几个知识点，full 为真时不管收起状态。
 */
function layoutBranch(cat, allSkills, dir, cols, measure, full = false) {
  const node = categoryNode(cat, measure, dir);
  const skills = full || isOpen(cat) ? allSkills : [];
  const nodes = [node];
  const wood = [];
  const twigs = [];
  const rowsOf = (items) => {
    const rows = [];
    for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols));
    return rows;
  };
  const skillW = (k) => measure(k.name, FONT.branch) + 64;
  const topicW = (t) => (t.direct ? 0 : measure(t.name + (t.fold && !t.fold.open ? " · " + t.items.length : ""), FONT.topic) + 44);
  const detailed = skills.filter((k) => k.topics.length);
  const skillX = node.w / 2 + 80;
  const topicX = skillX + Math.max(0, ...detailed.map(skillW)) + 66;
  const leafX = topicX + Math.max(0, ...detailed.flatMap((k) => k.topics.map(topicW))) + 46;

  let y = 0;
  const placed = [];
  for (const k of skills) {
    const kLink = k.path ? { path: k.path, heading: "" } : null;
    if (!k.topics.length) {
      placed.push({ skill: { kind: "leaf", big: true, text: k.name, state: k.state, x: skillX, y: y + 38, w: measure(k.name, FONT.skillLeaf) + 56, h: 76, link: kLink, toggle: k.path ? { path: k.path, property: true } : null }, topics: [] });
      y += 76 + 34;
      continue;
    }
    const skill = { kind: "branch", text: k.name, x: skillX, y: y + 44, w: skillW(k), h: 88, link: kLink, };
    skill.foldAt = foldSide(skill, dir);
    placed.push({ skill, topics: [] });
    if (!detailed.includes(k)) {
      y += 88 + 34;
      continue;
    }
    const top = y;
    placed[placed.length - 1].topics = k.topics.map((t) => {
      const link = t.path ? { path: t.path, heading: t.heading } : null;
      const rows = rowsOf(full || isOpen(t) ? t.items : []);
      const h = Math.max(76, rows.length * LEAF_STEP - (LEAF_STEP - LEAF_H));
      const mid = y + h / 2;
      const leaves = [];
      rows.forEach((row, ri) => {
        let x = leafX;
        for (const it of row) {
          const w = measure(it.name, FONT.leaf) + 40;
          leaves.push({ kind: "leaf", text: it.name, state: it.state, x, y: mid + (ri - (rows.length - 1) / 2) * LEAF_STEP, w, h: LEAF_H, link, toggle: itemToggle(t, it) });
          x += w + 18;
        }
      });
      y += h + 24;
      return { node: t.direct ? null : { kind: "topic", text: t.name, x: topicX, y: mid, w: topicW(t), h: 76, link, fold: t.fold, state: t.state, itemCount: t.items.length }, leaves };
    });
    skill.y = (top + y - 24) / 2;
    y += 26;
  }
  const half = Math.max(1, y / 2);
  // 中间的行略微靠外，整根枝呈弧形；x 从左边缘换算成中心
  const settle = (n) => {
    n.y -= half;
    n.x = dir * (n.x + n.w / 2 + 40 * (1 - Math.min(1, Math.abs(n.y) / half) ** 2));
    nodes.push(n);
  };
  const curve = (a, b, w0, w1) => {
    const dx = b.x - a.x;
    wood.push(limb([a.x, a.y], [a.x + dx * 0.55, a.y], [a.x + dx * 0.55, b.y], [b.x, b.y], w0, w1));
  };
  for (const p of placed) {
    settle(p.skill);
    curve(node, p.skill, 32, 15);
    for (const t of p.topics) {
      if (t.node) {
        settle(t.node);
        curve(p.skill, t.node, 17, 9);
      }
      const from = t.node || p.skill;
      t.leaves.forEach(settle);
      for (const leaf of t.leaves) twigs.push(twig([from.x, from.y], [leaf.x, leaf.y]));
    }
  }
  return { node, nodes, wood, twigs };
}

/* 折叠按钮跨在节点朝外的边上 */
const foldSide = (node, dir) => [dir * (node.w / 2 + 14), 0];

function categoryNode(cat, measure, dir) {
  const node = { kind: "category", text: cat.name, x: 0, y: 0, w: measure(cat.name, FONT.category) + 100, h: 108, link: cat.path ? { path: cat.path, heading: "" } : null };
  node.foldAt = foldSide(node, dir);
  return node;
}

/* 试几种每行个数，选在窗口里显示得最大的一种 */
function layoutTree(model, measure, aspect) {
  let best = null;
  const main = findMain(model);
  const crown = main ? layoutCrown(main.skill, measure) : null;
  for (const cols of [1, 2, 3, 4]) {
    const tree = growTree(model, measure, cols, crown);
    const b = tree.bounds;
    const size = Math.max((b.x1 - b.x0) / aspect, b.y1 - b.y0);
    if (!best || size < best.size) best = { tree, size };
  }
  return best.tree;
}

/*
 * 知识点最多的技能长成树顶的树冠；其他大类沿树干两侧长成侧枝。
 * 树冠所在大类的其余技能，也作为侧枝接在它的大类节点上。
 */
function growTree(model, measure, cols, crown = null) {
  const nodes = [];
  const wood = [];
  const twigs = [];
  const add = (u, dx, dy) => {
    u.nodes.forEach((n) => {
      n.x += dx;
      n.y += dy;
    });
    nodes.push(...u.nodes);
    wood.push(...u.wood.map((d) => shiftPath(d, dx, dy)));
    twigs.push(...u.twigs.map((d) => shiftPath(d, dx, dy)));
  };
  const main = findMain(model);
  let top = null;
  const units = [];
  if (main) {
    const open = isOpen(main.cat);
    if (open) add(crown || layoutCrown(main.skill, measure), 0, 0);
    top = categoryNode(main.cat, measure, 1);
    top.y = 310;
    nodes.push(top);
    if (open) wood.push(limb([0, top.y], [0, 230], [0, 160], [0, 60], 112, 96));
    const rest = main.cat.skills.filter((k) => k !== main.skill);
    if (open && rest.length) units.push({ cat: { name: main.cat.name, path: main.cat.path }, skills: rest, joined: true });
  }
  for (const cat of model) if (!main || cat !== main.cat) units.push({ cat, skills: cat.skills });

  // 顺序和左右按全部展开时的高度定，这样收起、展开时各分支不会换边
  for (const u of units) {
    const b = boundsOf(layoutBranch(u.cat, u.skills, 1, 2, measure, true).nodes);
    u.height = b.y1 - b.y0;
  }
  units.sort((a, b) => Number(!!b.joined) - Number(!!a.joined) || b.height - a.height);

  // 从下往上滑，贴近已经放好的节点，直到再近就会碰到
  const settleY = (u, x, floor) => {
    const hits = (dy) => u.nodes.some((a) => nodes.some((b) => Math.abs(a.x + x - b.x) < (a.w + b.w) / 2 + 100 && Math.abs(a.y + dy - b.y) < (a.h + b.h) / 2 + 40));
    let dy = Math.max(floor, (nodes.length ? boundsOf(nodes).y1 : 0) - boundsOf(u.nodes).y0 + 40);
    while (dy - 20 >= floor && !hits(dy - 20)) dy -= 20;
    return dy;
  };
  const boughs = [];
  const depth = { "-1": 0, 1: 0 };
  for (const u of units) {
    const dir = depth[-1] <= depth[1] ? -1 : 1;
    depth[dir] += u.height + 40;
    const b = layoutBranch(u.cat, u.skills, dir, cols, measure);
    const x = dir * (250 + b.node.w / 2);
    const dy = settleY(b, x, top ? top.y + 110 : 0);
    add(b, x, dy);
    boughs.push(b.node);
  }

  const content = nodes.length ? boundsOf(nodes).y1 : 0;
  const DROP = 190;
  const rootY = Math.max(top ? top.y + 420 : 0, content - 40, ...boughs.map((n) => n.y + DROP + 170));
  const root = { kind: "root", text: ROOT_NAME, x: 0, y: rootY, w: measure(ROOT_NAME, FONT.root) + 240, h: 140, link: { path: ROOT_NAME + ".md", heading: "" } };
  // 根节点两侧若有侧枝，往下让开
  while (nodes.some((n) => Math.abs(n.x) < (n.w + root.w) / 2 + 50 && Math.abs(n.y - root.y) < (n.h + root.h) / 2 + 40)) root.y += 20;
  const ry = root.y;
  const trunkTop = top ? top.y : (boughs.length ? Math.min(...boughs.map((n) => n.y)) : ry - 500) - 60;
  const trunk = [limb([0, ry + 60], [-26, ry - 180], [22, trunkTop + 160], [0, trunkTop], 200, top ? 112 : 40, 40)];
  for (const [dx, dy, w] of [[-420, 150, 74], [-230, 205, 60], [60, 215, 50], [250, 200, 60], [440, 145, 74]])
    trunk.push(limb([dx * 0.12, ry + 10], [dx * 0.35, ry + 95], [dx * 0.6, ry + dy * 0.72], [dx, ry + dy], w, 3));
  for (const n of boughs) {
    const y = Math.min(n.y + DROP, ry - 60);
    trunk.push(limb([0, y], [n.x * 0.2, y - 90], [n.x * 0.5, n.y + 50], [n.x, n.y], 92, 34));
  }
  nodes.push(root);
  const b = boundsOf(nodes);
  return { nodes, wood: trunk.concat(wood), twigs, rootY: ry, bounds: { x0: Math.min(b.x0, -440) - 50, x1: Math.max(b.x1, 440) + 50, y0: b.y0 - 50, y1: Math.max(ry + 225, b.y1 + 50) } };
}

/* ---------- 画图 ---------- */

const SVG = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs, parent) {
  const el = document.createElementNS(SVG, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(el);
  return el;
}

function drawTree(world, tree, onOpen, onToggle, onFold, onDocument, onTopicStatus) {
  const { x0, x1, y0, y1 } = tree.bounds;
  const W = x1 - x0;
  const H = y1 - y0;
  world.replaceChildren();
  world.style.width = W + "px";
  world.style.height = H + "px";
  const svg = svgEl("svg", { viewBox: `${x0} ${y0} ${W} ${H}`, width: W, height: H, class: "skill-tree-wood" }, world);
  const defs = svgEl("defs", {}, svg);
  const wood = svgEl("linearGradient", { id: "skill-tree-bark", gradientUnits: "userSpaceOnUse", x1: 0, y1: tree.rootY + 200, x2: 0, y2: y0 }, defs);
  for (const [o, c] of [[0, "#3a3570"], [0.3, "#5650a8"], [0.62, "#6d68c9"], [1, "#57539c"]]) svgEl("stop", { offset: o, "stop-color": c }, wood);
  const glow = svgEl("radialGradient", { id: "skill-tree-glow" }, defs);
  for (const [o, c, a] of [[0, "#4b46a8", 0.42], [0.55, "#312e81", 0.16], [1, "#312e81", 0]]) svgEl("stop", { offset: o, "stop-color": c, "stop-opacity": a }, glow);
  svgEl("ellipse", { cx: (x0 + x1) / 2, cy: y0 + H * 0.45, rx: W * 0.5, ry: H * 0.45, fill: "url(#skill-tree-glow)" }, svg);
  svgEl("path", { d: tree.twigs.join("") || "M0 0", fill: "none", stroke: "#5a56a3", "stroke-width": 5, "stroke-linecap": "round" }, svg);
  const g = svgEl("g", { fill: "url(#skill-tree-bark)" }, svg);
  for (const d of tree.wood) svgEl("path", { d }, g);
  const nodeKeys = new Map();
  for (const n of tree.nodes) {
    const el = document.createElement("div");
    el.className = `skill-tree-node is-${n.kind}` + (n.state ? ` ${STATE_CLASS[n.state]}` : "");
    const baseKey = JSON.stringify([n.kind, n.text, n.link?.path, n.link?.heading, n.toggle?.key]);
    const occurrence = nodeKeys.get(baseKey) || 0;
    nodeKeys.set(baseKey, occurrence + 1);
    el.dataset.motionKey = baseKey + ":" + occurrence;
    if (n.state) el.dataset.skillState = n.state;
    if (n.kind === "topic" && n.link) {
      el.skillSelection = { type: "topic", ...n.link, name: n.text, state: n.state };
      el.skillFold = n.fold;
    } else if (n.toggle) {
      el.skillSelection = { type: n.toggle.property ? "property" : "item", ...n.toggle };
    }
    el.textContent = n.text;
    el.style.left = n.x - n.w / 2 - x0 + "px";
    el.style.top = n.y - n.h / 2 - y0 + "px";
    el.style.width = n.w + "px";
    el.style.height = n.h + "px";
    el.style.fontSize = (n.font || FONT[n.big ? "skillLeaf" : n.kind]) + "px";
    if (n.kind === "topic" && n.link) {
      el.title = "单击切换状态，长按查看详情";
      el.addEventListener("click", () => onTopicStatus({ ...n.link, name: n.text, state: n.state }));
    } else if (n.topic?.path) {
      el.title = "打开主题知识列表";
      el.addEventListener("click", () => onDocument(n.topic));
    } else if (n.toggle && !n.toggle.property) {
      el.title = "单击切换状态，长按查看详情";
      el.addEventListener("click", () => onToggle(n.toggle));
    } else if (n.link) {
      if (n.toggle) el.title = "单击切换状态，Cmd+单击打开笔记";
      el.addEventListener("click", (e) => (n.toggle && !e.metaKey && !e.ctrlKey ? onToggle(n.toggle) : onOpen(n.link)));
    } else el.classList.add("is-static");
    world.appendChild(el);
    if (n.toggle && !n.toggle.property) {
      bindTopicHold(el, null, () => onDocument(n.toggle));
      continue;
    }
    if (n.kind === "topic" && n.link) {
      bindTopicHold(el, n.fold, () => onDocument({ ...n.link, name: n.text }));
      if (n.fold) {
        if (!n.fold.open) {
          const count = el.appendChild(document.createElement("span"));
          count.className = "skill-topic-count";
          count.textContent = " · " + (n.itemCount || 0);
        }
        el.title = "单击切换状态，长按打开看板，右键展开或收起";
        el.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.pointerType === "touch") return;
          // 右键单击由画布在松开时处理，以便区分平移。
        });
      }
    }
  }
}

/* 单击切换状态，按住半秒打开详情。拖动时取消长按。 */
function bindTopicHold(el, fold, onFold) {
  let press = null;
  let suppressClick = false;
  const clear = () => {
    if (press) clearTimeout(press.timer);
    press = null;
    el.classList.remove("is-holding", "is-ready");
  };
  el.classList.add("is-holdable");
  el.title = "单击切换状态，长按打开看板";
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    clear();
    suppressClick = false;
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, ready: false };
    press.timer = setTimeout(() => {
      if (!press) return;
      press.ready = true;
      el.classList.add("is-ready");
    }, HOLD_MS);
    el.classList.add("is-holding");
  });
  el.addEventListener("pointermove", (e) => {
    if (press && e.pointerId === press.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) clear();
  });
  el.addEventListener("pointerup", (e) => {
    if (!press || e.pointerId !== press.id) return;
    const ready = press.ready;
    clear();
    if (ready) {
      suppressClick = true;
      onFold();
    }
  });
  el.addEventListener("pointerleave", clear);
  el.addEventListener("pointercancel", clear);
  el.addEventListener("click", (e) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  el.addEventListener("contextmenu", (e) => { if (press) e.preventDefault(); });
  el.addEventListener("keydown", (e) => {
    if (e.key === " " && !e.repeat) {
      e.preventDefault();
      onFold();
    } else if (e.key === "Enter" && !e.repeat) {
      e.preventDefault();
      el.click();
    }
  });
}

class SkillTreeView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.scale = 1;
    this.offset = [0, 0];
    this.fitted = true; // 用户没动过视角时，窗口或内容变化后自动适配
    this.run = 0;
    this.navigation = true;
  }
  getViewType() {
    return VIEW_TYPE;
  }
  getDisplayText() {
    return "技能树";
  }
  getIcon() {
    return "trees";
  }

  async onOpen() {
    const root = this.contentEl;
    root.replaceChildren();
    root.classList.add("skill-tree-view");
    this.world = root.appendChild(document.createElement("div"));
    this.world.className = "skill-tree-world";
    this.message = root.appendChild(document.createElement("div"));
    this.message.className = "skill-tree-message";
    const bar = root.appendChild(document.createElement("div"));
    bar.className = "skill-tree-bar";
    const legend = bar.appendChild(document.createElement("div"));
    legend.className = "skill-tree-legend";
    for (const s of STATES) {
      const el = legend.appendChild(document.createElement("span"));
      el.className = `skill-tree-node ${STATE_CLASS[s]} is-static`;
      el.textContent = s;
    }
    const tools = root.appendChild(document.createElement("div"));
    tools.className = "skill-tree-tools";
    const center = () => [root.clientWidth / 2, root.clientHeight / 2];
    for (const [icon, label, fn] of [
      ["zoom-in", "放大", () => this.animateViewport(() => this.zoom(1.25, ...center()))],
      ["zoom-out", "缩小", () => this.animateViewport(() => this.zoom(0.8, ...center()))],
      ["maximize", "看整棵树", () => this.animateViewport(() => this.fit())],
    ]) {
      const b = tools.appendChild(document.createElement("button"));
      b.className = "clickable-icon";
      b.setAttribute("aria-label", label);
      setIcon(b, icon);
      b.addEventListener("click", fn);
    }
    root.addEventListener("pointerdown", () => this.viewportMotion?.cancel(), { capture: true });
    this.bindPointer(root);
    this.refresh = debounce(() => this.update(), 150, true);
    const relevant = (path) => path.startsWith(SKILL_DIR + "/") || path.startsWith(CATEGORY_DIR + "/") || path === SKILL_DIR || path === CATEGORY_DIR;
    const { vault } = this.app;
    for (const ev of ["modify", "create", "delete"]) this.registerEvent(vault.on(ev, (f) => relevant(f.path) && this.refresh()));
    this.registerEvent(vault.on("rename", (f, old) => (relevant(f.path) || relevant(old)) && this.refresh()));
    await this.update();
  }

  async onClose() {
    this.run++;
    this.refresh?.cancel();
  }

  onResize() {
    if (this.fitted) this.fit();
  }

  bindPointer(root) {
    this.selected = new Map();
    let drag = null;
    let dragged = false;
    const box = root.appendChild(document.createElement("div"));
    box.className = "skill-selection-box";
    box.hidden = true;
    const bar = root.appendChild(document.createElement("div"));
    bar.className = "skill-selection-bar";
    bar.hidden = true;
    const repaint = () => {
      for (const el of this.world.querySelectorAll("[data-motion-key]")) {
        el.classList.toggle("is-selected", this.selected.has(el.dataset.motionKey));
      }
      bar.hidden = !this.selected.size;
      if (!this.selected.size) return;
      const bounds = [...this.world.querySelectorAll("[data-motion-key].is-selected")].map((el) => el.getBoundingClientRect());
      if (!bounds.length) return;
      const r = root.getBoundingClientRect();
      const x0 = Math.min(...bounds.map((b) => b.left)) - r.left;
      const x1 = Math.max(...bounds.map((b) => b.right)) - r.left;
      const y0 = Math.min(...bounds.map((b) => b.top)) - r.top;
      const y1 = Math.max(...bounds.map((b) => b.bottom)) - r.top;
      const w = bar.offsetWidth, h = bar.offsetHeight;
      let x = x1 + 10, y = y0;
      if (x + w > r.width - 8) { x = x0; y = y1 + 10; }
      if (y + h > r.height - 8) y = y0 - h - 10;
      bar.style.left = Math.max(8, Math.min(x, r.width - w - 8)) + "px";
      bar.style.top = Math.max(8, Math.min(y, r.height - h - 8)) + "px";
    };
    this.repaintSelection = repaint;
    for (const state of ["未学", "掌握", "熟悉"]) {
      const button = bar.appendChild(document.createElement("button"));
      button.className = "skill-bulk-" + STATE_CLASS[state];
      button.title = "设为" + state;
      button.setAttribute("aria-label", "设为" + state);
      const dot = button.appendChild(document.createElement("span"));
      dot.className = "skill-bulk-dot";
      const label = button.appendChild(document.createElement("span"));
      label.textContent = state;
      button.onclick = async () => {
        button.disabled = true;
        try {
          await this.plugin.setSelectionState([...this.selected.values()], state);
          this.selected.clear();
          repaint();
          await this.update();
        } catch (error) { new Notice("批量保存失败：" + error.message); }
        finally { button.disabled = false; }
      };
    }
    const clear = bar.appendChild(document.createElement("button"));
    clear.className = "skill-bulk-clear";
    clear.title = "取消选择";
    clear.setAttribute("aria-label", "取消选择");
    setIcon(clear, "x");
    clear.onclick = () => { this.selected.clear(); repaint(); };
    this.registerDomEvent(root, "contextmenu", (e) => e.preventDefault());
    this.registerDomEvent(root, "auxclick", (e) => { if (e.button === 2) e.preventDefault(); });
    this.registerDomEvent(root, "pointerdown", (e) => {
      dragged = false;
      if ((e.button !== 0 && e.button !== 2) || e.target.closest(".skill-tree-tools, .skill-tree-folds, .skill-selection-bar")) return;
      drag = {
        id: e.pointerId, button: e.button, x: e.clientX, y: e.clientY,
        from: this.offset.slice(), moved: false, additive: e.shiftKey,
        initial: new Map(this.selected), fold: e.target.closest(".skill-tree-node")?.skillFold
      };
      if (e.button === 2) e.preventDefault();
    });
    this.registerDomEvent(root, "pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (!e.buttons) { drag = null; box.hidden = true; return; }
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      if (!drag.moved) {
        drag.moved = true;
        dragged = true;
        root.setPointerCapture(e.pointerId);
        root.classList.add(drag.button === 2 ? "is-dragging" : "is-selecting");
      }
      this.fitted = false;
      if (drag.button === 2) {
        this.offset = [drag.from[0] + dx, drag.from[1] + dy];
        this.applyTransform();
      } else {
        const r = root.getBoundingClientRect();
        const x0 = Math.min(drag.x, e.clientX), x1 = Math.max(drag.x, e.clientX);
        const y0 = Math.min(drag.y, e.clientY), y1 = Math.max(drag.y, e.clientY);
        box.hidden = false;
        Object.assign(box.style, { left: x0 - r.left + "px", top: y0 - r.top + "px", width: x1 - x0 + "px", height: y1 - y0 + "px" });
        this.selected = drag.additive ? new Map(drag.initial) : new Map();
        for (const el of this.world.querySelectorAll("[data-motion-key]")) {
          if (!el.skillSelection) continue;
          const b = el.getBoundingClientRect();
          if (b.right >= x0 && b.left <= x1 && b.bottom >= y0 && b.top <= y1) {
            this.selected.set(el.dataset.motionKey, el.skillSelection);
          }
        }
        repaint();
      }
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (e.type === "pointerup" && !drag.moved) {
        if (drag.button === 2 && drag.fold) this.setFold(drag.fold);
        if (drag.button === 0 && !drag.additive && this.selected.size) {
          this.selected.clear();
          repaint();
        }
      }
      drag = null;
      box.hidden = true;
      root.classList.remove("is-dragging", "is-selecting");
    };
    this.registerDomEvent(root, "click", (e) => {
      if (!dragged) return;
      dragged = false;
      e.stopImmediatePropagation();
      e.preventDefault();
    }, { capture: true });
    this.registerDomEvent(root, "pointerup", end);
    this.registerDomEvent(root, "pointercancel", end);
    this.registerDomEvent(root, "wheel", (e) => {
      if (e.target.closest(".skill-selection-bar")) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const r = root.getBoundingClientRect();
        this.zoom(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.01), e.clientX - r.left, e.clientY - r.top);
      } else {
        this.fitted = false;
        this.offset = [this.offset[0] - e.deltaX, this.offset[1] - e.deltaY];
        this.applyTransform();
      }
    }, { passive: false });
  }

  animateViewport(change) {
    const from = getComputedStyle(this.world).transform;
    this.viewportMotion?.cancel();
    change();
    const to = this.world.style.transform;
    if (from === to || !this.world.animate) return;
    this.viewportMotion = this.world.animate([{ transform: from }, { transform: to }], {
      duration: 280, easing: "cubic-bezier(.2,.75,.25,1)"
    });
  }

  zoom(factor, px, py) {
    const next = Math.min(2.5, Math.max(0.05, this.scale * factor));
    const k = next / this.scale;
    this.offset = [px - (px - this.offset[0]) * k, py - (py - this.offset[1]) * k];
    this.scale = next;
    this.fitted = false;
    this.applyTransform();
  }

  fit() {
    const w = this.contentEl.clientWidth;
    const h = this.contentEl.clientHeight;
    if (!this.tree || !w || !h) return;
    const { x0, x1, y0, y1 } = this.tree.bounds;
    this.scale = Math.min(w / (x1 - x0), h / (y1 - y0), 1);
    this.offset = [(w - (x1 - x0) * this.scale) / 2, (h - (y1 - y0) * this.scale) / 2];
    this.fitted = true;
    this.applyTransform();
  }

  applyTransform() {
    this.viewportMotion?.cancel();
    this.world.style.transform = `translate(${this.offset[0]}px, ${this.offset[1]}px) scale(${this.scale})`;
    this.repaintSelection?.();
  }

  aspect() {
    const { clientWidth: w, clientHeight: h } = this.contentEl;
    return w && h ? Math.min(2.2, Math.max(0.8, w / h)) : 1.2;
  }

  measure() {
    const ctx = document.createElement("canvas").getContext("2d");
    const family = getComputedStyle(this.contentEl).fontFamily || "sans-serif";
    return (text, size) => {
      ctx.font = `700 ${size}px ${family}`;
      return ctx.measureText(text).width;
    };
  }

  async readModel() {
    const { vault } = this.app;
    const files = vault.getMarkdownFiles().sort((a, b) => byName(a.path, b.path));
    const inside = (dir) => files.filter((f) => f.path.startsWith(dir + "/"));
    const notes = await Promise.all(inside(SKILL_DIR).map(async (f) => ({ path: f.path, text: await vault.cachedRead(f) })));
    const model = buildModel(inside(CATEGORY_DIR).map((f) => ({ name: f.basename, path: f.path })), parseSkills(notes, parseYaml));
    return applyFolds(model, this.plugin.folds, this.plugin.topicStates);
  }

  async update() {
    const run = ++this.run;
    try {
      const model = await this.readModel();
      if (run !== this.run) return; // 读的过程中笔记又变了，或视图已关闭
      const old = this.tree;
      const animateFold = this.pendingFold;
      this.pendingFold = false;
      const before = new Map();
      if (animateFold) for (const el of this.world.querySelectorAll("[data-motion-key]")) {
        before.set(el.dataset.motionKey, el.getBoundingClientRect());
      }
      const previousStates = new Map([...this.world.querySelectorAll("[data-skill-state]")].map(el => [el.dataset.motionKey, el.dataset.skillState]));
      this.model = model;
      this.tree = layoutTree(model, this.measure(), this.aspect());
      drawTree(this.world, this.tree, (link) => this.openNote(link), (target) => this.toggle(target), (fold) => this.setFold(fold), (topic) => this.plugin.openTopic(topic), (topic) => this.plugin.toggleTopic(topic));
      this.repaintSelection?.();
      for (const el of this.world.querySelectorAll("[data-skill-state]")) {
        const previous = previousStates.get(el.dataset.motionKey);
        if (previous && previous !== el.dataset.skillState) pulseSkillState(el);
      }
      this.message.textContent = model.length ? "" : `还没有技能。在“${SKILL_DIR}”文件夹里新建一篇笔记试试。`;
      if ((this.fitted && !animateFold) || !old) this.fit();
      else {
        // 树的边界变了，保持用户正在看的位置不跳；刚折叠过，就让那个节点留在原处
        const find = (tree) => tree.nodes.find((n) => n.fold && n.fold.key === this.anchor);
        const from = find(old);
        const to = find(this.tree);
        const shift = (axis, edge) => this.tree.bounds[edge] - old.bounds[edge] - (from && to ? to[axis] - from[axis] : 0);
        this.offset = [this.offset[0] + shift("x", "x0") * this.scale, this.offset[1] + shift("y", "y0") * this.scale];
        this.applyTransform();
      }
      if (animateFold) {
        this.world.querySelector(".skill-tree-wood g")?.animate(
          [{ opacity: .35, clipPath: "inset(100% 0 0 0)" }, { opacity: 1, clipPath: "inset(0 0 0 0)" }],
          { duration: 360, easing: "cubic-bezier(.2,.75,.25,1)" }
        );
        const scale = this.scale || 1;
        for (const el of this.world.querySelectorAll("[data-motion-key]")) {
          const previous = before.get(el.dataset.motionKey);
          if (previous) {
            const next = el.getBoundingClientRect();
            const dx = (previous.left - next.left) / scale;
            const dy = (previous.top - next.top) / scale;
            if (Math.hypot(dx, dy) > 0.5) el.animate(
              [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
              { duration: 320, easing: "cubic-bezier(.2,.75,.25,1)" }
            );
          } else {
            el.animate([{ opacity: 0, scale: ".88" }, { opacity: 1, scale: "1" }],
              { duration: 260, easing: "cubic-bezier(.2,.75,.25,1)" });
          }
        }
        this.world.querySelector(".skill-tree-wood")?.animate(
          [{ opacity: .45 }, { opacity: 1 }], { duration: 280, easing: "ease-out" }
        );
      }
      this.anchor = null;
    } catch (e) {
      console.error("技能树：画图失败", e);
      if (run === this.run) this.message.textContent = `画图出错：${e.message}`;
    }
  }

  async toggle(target) {
    const { vault } = this.app;
    const file = vault.getFileByPath(target.path);
    if (!file) return;
    let found = true;
    try {
      await vault.process(file, (text) => {
        const next = target.property ? toggleProperty(text) : toggleItem(text, target);
        found = next !== null;
        return found ? next : text;
      });
    } catch (e) {
      console.error("技能树：写入状态失败", e);
      new Notice(`没能改动笔记：${e.message}`);
      return;
    }
    if (!found) new Notice("笔记刚刚变过，没找到这个知识点。请等图更新后再点。");
    this.refresh();
  }

  setFold({ key, open }) {
    this.pendingFold = true;
    this.anchor = key;
    return this.plugin.saveFolds({ [key]: !open });
  }

  foldAll(open) {
    const all = (this.model || []).flatMap((c) => c.skills.flatMap((k) => k.topics)).filter((x) => x.fold);
    this.fitted = true; // 整棵树都变了，重新看全貌
    return this.plugin.saveFolds(Object.fromEntries(all.map((x) => [x.fold.key, open])));
  }

  async openNote({ path, heading }) {
    const { workspace, vault } = this.app;
    if (!vault.getFileByPath(path)) return;
    const open = workspace.getLeavesOfType("markdown").find((l) => l.view instanceof MarkdownView && l.view.file?.path === path);
    if (open) workspace.setActiveLeaf(open, { focus: true });
    await workspace.openLinkText(heading ? `${path}#${heading}` : path, "", open ? false : "tab");
  }
}

/* 编辑视图里给 #掌握 #熟悉 #未学 上色 */
function stateTagColors() {
  const matcher = new MatchDecorator({
    regexp: /#(掌握|熟悉|未学)(?![\p{L}\p{N}_/-])/gu,
    decoration: (m) => Decoration.mark({ class: `skill-tree-tag ${STATE_CLASS[m[1]]}` }),
  });
  return Prec.highest(
    ViewPlugin.fromClass(
      class {
        constructor(view) {
          this.decorations = matcher.createDeco(view);
        }
        update(u) {
          this.decorations = matcher.updateDeco(u, this.decorations);
        }
      },
      { decorations: (v) => v.decorations }
    )
  );
}

/* 主题列表直接读写原笔记，保留列表以外的内容。 */
function topicSection(text, heading) {
  return parseSections(splitFrontmatter(text, parseYaml)).find((s) => s.heading === (heading || ""));
}

function itemRange(lines, item) {
  let at = item.line;
  if (lineKey(lines[at] || "") !== item.key) {
    const matches = lines.flatMap((line, i) => lineKey(line) === item.key ? [i] : []);
    if (matches.length !== 1) throw new Error("知识点位置已变化，请重新打开列表");
    at = matches[0];
  }
  let end = at + 1;
  while (end < lines.length) {
    if (/^(?:\t| {2,})\s*\S/.test(lines[end])) { end++; continue; }
    if (!lines[end].trim()) {
      let next = end;
      while (next < lines.length && !lines[next].trim()) next++;
      if (/^(?:\t| {2,})\s*\S/.test(lines[next] || "")) { end = next; continue; }
    }
    break;
  }
  return { at, end };
}

const KNOWLEDGE_GUIDES = {
  "变量与赋值": "变量是指向值的名字，赋值让名字关联到一个值。",
  "字面量": "直接写在代码中的值，例如 42 或 \"你好\"。",
  "标识符": "变量、函数等在代码中使用的名称。",
  "变量交换": "将两个变量的值互换。",
  "input 与 print": "input 读取用户输入，print 将内容输出到屏幕。",
  "整数": "表示没有小数部分的数字，Python 中类型为 int。",
  "浮点数": "表示带小数部分的近似数值，类型为 float。",
  "字符串": "由字符组成的序列，通常用引号包围。",
  "布尔值": "只有 True 和 False 两种值，用于表示真假。",
  "类型转换": "将值转换为另一种类型，例如把文字转换成整数。",
  "算术运算符": "执行加减乘除等数值运算的符号。",
  "赋值运算符": "将值赋给变量，或在运算后更新变量。",
  "比较运算符": "比较两个值的关系，结果通常为布尔值。",
  "逻辑运算符": "用 and、or、not 组合或反转条件。",
  "if / elif / else": "根据条件选择执行不同的代码分支。",
  "match 模式匹配": "按值或结构匹配模式，执行对应分支。",
  "for 循环": "依次遍历一个可迭代对象中的元素。",
  "while 循环": "在条件为真时反复执行代码。",
  "break 与 continue": "break 结束当前循环，continue 跳到下一次迭代。",
  "range": "生成可用于遍历的整数范围。",
  "嵌套循环": "在一个循环内部再运行另一个循环。",
  "字符串拼接": "将多个字符串连接成一个字符串。",
  "字符串格式化": "把变量值按指定格式填入文本。",
  "字符串切片": "按起止位置和步长取出字符串的一部分。",
  "字符串常用方法": "使用 split、strip、replace 等方法处理文本。",
  "f-string": "在带 f 前缀的字符串中用花括号插入表达式。",
  "列表": "按顺序保存元素、可以修改的容器。",
  "列表切片": "按范围从列表中取出一部分元素。",
  "列表常用方法": "用 append、extend、pop 等方法增删列表元素。",
  "列表解包": "将列表中的元素分别赋给多个变量。",
  "元组": "按顺序保存元素的不可变序列。",
  "元组组包与解包": "把多个值组成元组，或将元组元素赋给变量。",
  "字典": "用键和值的对应关系保存数据。",
  "字典常用操作": "通过键读取、更新或删除字典中的值。",
  "集合": "保存不重复元素的无序容器。",
  "列表推导式": "用一个表达式遍历并生成新列表。",
  "字典推导式": "通过遍历表达式快速生成键值对字典。",
  "定义与调用函数": "用 def 定义可复用的代码，再通过函数名和括号调用。",
  "返回值": "函数执行 return 后交给调用方的结果；未写 return 时返回 None。",
  "函数说明文档": "函数体开头的文档字符串，用于说明用途、参数和返回结果。",
  "函数嵌套调用": "把一个函数的调用放在另一个函数中，或把结果作为参数传入。",
  "局部与全局变量": "局部变量在函数作用域内，全局变量定义在模块作用域。",
  "lambda": "用单个表达式创建匿名函数。",
  "递归": "函数通过调用自身解决更小的同类问题，需要终止条件。",
  "位置参数": "按传入顺序与函数参数对应的值。",
  "默认参数": "调用时未提供该参数时使用预设值。",
  "关键字参数": "通过参数名指定传入的值。",
  "*args": "把额外的位置参数收集为元组。",
  "**kwargs": "把额外的关键字参数收集为字典。",
  "函数作为参数": "把函数作为值传给另一个函数调用。",
  "闭包": "内部函数在外部函数结束后仍可访问其捕获的变量。",
  "装饰器": "接收函数或类并扩展其行为的可调用对象。",
  "生成器与 yield": "yield 暂停函数并产出一个值，下次迭代时从暂停处继续。",
  "迭代器": "通过 next 逐个返回元素的对象。",
  "导入模块": "使用 import 将模块中的名称引入当前代码。",
  "自己写模块": "将可复用的代码放进 Python 文件供其他文件导入。",
  "包": "组织相关模块的目录结构。",
  "用 pip 装第三方库": "用 pip 将外部 Python 包安装到当前环境。",
  "虚拟环境": "为项目隔离 Python 依赖和安装位置的环境。",
  "try / except": "捕获并处理 try 代码块中发生的异常。",
  "主动抛出异常": "用 raise 明确报告无法正常处理的情况。",
  "读写文本文件": "通过文件对象读取或写入文本。",
  "with 语句": "管理资源的进入和退出，例如自动关闭文件。",
  "读写 JSON": "将 Python 数据与 JSON 文本相互转换。",
  "类与对象": "类定义结构和行为，对象是类的具体实例。",
  "构造方法": "通常用 __init__ 初始化新对象的属性。",
  "实例方法": "以实例为第一个参数的方法，可以访问实例状态。",
  "魔法方法": "形如 __len__ 的特殊方法，用来定义对象的内置行为。",
  "实例属性与类属性": "实例属性属于对象，类属性定义在类上并可由实例访问。",
  "封装": "把相关数据和操作组织在一起，提供清晰的访问接口。",
  "继承": "子类复用或扩展父类的属性和方法。",
  "方法重写": "子类提供同名方法以改变继承来的行为。",
  "多继承": "一个类同时继承多个父类。",
  "多态": "不同对象通过相同接口表现出各自的行为。",
  "鸭子类型": "关注对象能否执行所需操作，而非它的具体类型。",
  "抽象类 ABC": "用抽象方法约定子类必须实现的接口。",
  "类型标注": "在代码中标明预期类型，帮助阅读和静态检查。",
  "用 pytest 写测试": "用 pytest 运行测试，并用 assert 验证结果。",
  "async / await": "async 定义协程，await 等待异步操作完成。",
  "asyncio 并发任务": "在事件循环中调度多个协程任务。",
  "Web 初识": "Web 应用通过网络接收请求并返回响应。",
  "FastAPI 入门程序": "用 FastAPI 创建应用并定义接口。",
  "FastAPI 路由": "将请求路径和 HTTP 方法映射到处理函数。",
  "FastAPI 请求参数": "从路径、查询字符串或请求体读取输入。",
  "FastAPI 数据校验": "根据类型和模型检查请求数据是否符合要求。",
  "FastAPI 返回 JSON": "将处理结果序列化为 JSON 响应。",
  "日志记录": "记录运行信息，便于观察程序行为。",
  "接口异常处理": "将接口中的异常转换为合适的错误响应。",
  "Matplotlib 入门": "用 Matplotlib 创建和展示数据图表。",
  "图表信息": "设置图表标题、坐标轴标签和图例。",
  "柱状图": "用柱子的长度比较不同类别的数值。",
  "饼状图": "用扇区展示各部分占整体的比例。",
  "DataFrame": "Pandas 中带行列标签的二维表格。",
  "Series": "Pandas 中带索引的一维数据序列。",
  "读取与写入": "在文件和数据表之间导入或导出数据。",
  "查询与选择": "按行、列标签或条件选择数据。",
  "数据过滤": "保留满足指定条件的数据行。",
  "Pandas 数据清洗": "处理缺失值、重复行和不一致的数据。",
  "排序": "按指定列或索引调整数据顺序。",
  "分组": "按某个字段划分数据并分别统计。",
  "Streamlit 入门": "用 Python 脚本快速构建交互式页面。",
  "基础用法": "用 Streamlit 的组件展示文字、数据和输入控件。",
  "页面设置": "配置页面标题、图标和布局等属性。",
  "界面布局": "使用列、容器等组件安排页面内容。",
  "侧边栏": "将控件或内容放在页面侧边区域。",
  "消息展示": "用聊天组件显示用户和助手的消息。",
  "流式输出": "随着数据生成逐步更新页面内容。",
  "会话管理": "通过会话状态在页面重运行时保留数据。",
  "网络基础概念": "理解客户端、服务端和请求响应之间的关系。",
  "HTTP 协议": "客户端用请求访问资源，服务端返回响应的协议。",
  "请求数据格式": "约定请求参数和正文如何编码与传递。",
  "Apifox 接口测试": "使用 Apifox 构造请求并查看接口响应。",
  "用 requests 调 API": "用 requests 发送 HTTP 请求并读取响应。",
  "代码调用大模型": "通过模型服务接口提交输入并获取模型输出。",
  "会话记忆": "保存并在后续请求中传入相关对话历史。",
  "部署方案": "选择模型运行位置、服务方式和所需资源。",
  "Ollama 本地部署": "使用 Ollama 在本地运行并调用模型。",
  "DeepSeek 开放 API": "通过 DeepSeek 提供的接口调用模型。",
  "robots 协议": "网站通过 robots.txt 向爬虫说明访问规则。",
  "入门程序": "用请求获取页面并处理返回内容的基础流程。",
  "分页数据": "从多个分页请求中依次获取数据。",
  "网页结构": "HTML 标签组织页面内容形成树状结构。",
  "解析网页": "从 HTML 中提取需要的文本、属性或元素。",
  "XPath": "用路径表达式在文档树中选择节点。",
  "csv 操作": "读取和写入逗号分隔的表格数据。",
  "数据清洗": "整理缺失、重复或格式不一致的数据。",
  "正则表达式": "用模式匹配、提取或替换文本。"
};

const PYTHON_EXAMPLES = {
  "定义与调用函数": "def greet(name):\n    print(f\"你好，{name}\")\n\ngreet(\"小林\")",
  "返回值": "def add(a, b):\n    return a + b\n\nresult = add(2, 3)",
  "函数说明文档": "def square(x):\n    \"\"\"返回 x 的平方。\"\"\"\n    return x * x\n\nprint(square.__doc__)",
  "函数嵌套调用": "def double(x):\n    return x * 2\n\nprint(double(abs(-3)))",
  "局部与全局变量": "total = 10\n\ndef show():\n    local = 2\n    return total + local",
  "lambda": "double = lambda x: x * 2\nprint(double(3))",
  "递归": "def factorial(n):\n    if n <= 1:\n        return 1\n    return n * factorial(n - 1)",
  "变量与赋值": "score = 90\nscore = score + 1",
  "字面量": "number = 42\ntext = \"你好\"",
  "标识符": "student_name = \"小林\"",
  "变量交换": "a, b = 1, 2\na, b = b, a",
  "input 与 print": "name = input(\"你的名字：\")\nprint(\"你好，\", name)",
  "整数": "count = 12\nprint(type(count))",
  "浮点数": "price = 3.14",
  "字符串": "name = \"Python\"",
  "布尔值": "ready = True\nprint(not ready)",
  "类型转换": "number = int(\"42\")\ntext = str(number)",
  "算术运算符": "print(7 + 3, 7 // 3, 7 % 3)",
  "赋值运算符": "count = 1\ncount += 2",
  "比较运算符": "print(3 < 5, 3 == 5)",
  "逻辑运算符": "age = 20\nprint(age >= 18 and age < 60)",
  "if / elif / else": "score = 85\nif score >= 90:\n    print(\"优秀\")\nelif score >= 60:\n    print(\"及格\")\nelse:\n    print(\"未及格\")",
  "for 循环": "for name in [\"小林\", \"小周\"]:\n    print(name)",
  "while 循环": "n = 3\nwhile n > 0:\n    n -= 1",
  "break 与 continue": "for n in range(5):\n    if n == 2:\n        continue\n    if n == 4:\n        break\n    print(n)",
  "range": "for n in range(3):\n    print(n)",
  "嵌套循环": "for x in range(2):\n    for y in range(2):\n        print(x, y)",
  "字符串拼接": "text = \"你好\" + \"，世界\"",
  "字符串格式化": "text = \"姓名：{}\".format(\"小林\")",
  "字符串切片": "text = \"Python\"\nprint(text[0:3])",
  "字符串常用方法": "text = \" hello \"   \nprint(text.strip().upper())",
  "f-string": "name = \"小林\"\nprint(f\"你好，{name}\")",
  "列表": "items = [1, 2, 3]\nitems.append(4)",
  "列表切片": "items = [1, 2, 3, 4]\nprint(items[1:3])",
  "列表常用方法": "items = [1, 2]\nitems.append(3)\nitems.pop()",
  "列表解包": "a, b = [1, 2]",
  "元组": "point = (3, 4)",
  "元组组包与解包": "point = 3, 4\nx, y = point",
  "字典": "person = {\"name\": \"小林\", \"age\": 20}",
  "字典常用操作": "person = {\"name\": \"小林\"}\nprint(person.get(\"name\"))",
  "集合": "unique = {1, 2, 2, 3}",
  "列表推导式": "squares = [x * x for x in range(4)]",
  "字典推导式": "squares = {x: x * x for x in range(4)}",
  "位置参数": "def sub(a, b):\n    return a - b\n\nprint(sub(5, 2))",
  "默认参数": "def greet(name=\"朋友\"):\n    return \"你好，\" + name",
  "关键字参数": "def greet(name, message):\n    return message + name\n\ngreet(name=\"小林\", message=\"你好，\")",
  "*args": "def total(*args):\n    return sum(args)\n\nprint(total(1, 2, 3))",
  "**kwargs": "def show(**kwargs):\n    return kwargs\n\nshow(name=\"小林\")",
  "函数作为参数": "def apply(fn, x):\n    return fn(x)\n\nprint(apply(abs, -3))",
  "闭包": "def make_adder(n):\n    def add(x):\n        return x + n\n    return add",
  "装饰器": "def log(fn):\n    def wrapper():\n        print(\"开始\")\n        return fn()\n    return wrapper\n\n@log\ndef run():\n    print(\"运行\")",
  "生成器与 yield": "def count():\n    yield 1\n    yield 2\n\nfor n in count():\n    print(n)",
  "迭代器": "it = iter([1, 2])\nprint(next(it))",
  "导入模块": "import math\nprint(math.sqrt(9))",
  "自己写模块": "# helpers.py\ndef double(x):\n    return x * 2\n\n# main.py 中可使用\n# from helpers import double",
  "包": "# mypackage/__init__.py\n# mypackage/helpers.py\nfrom mypackage import helpers",
  "try / except": "try:\n    n = int(\"abc\")\nexcept ValueError:\n    n = 0",
  "主动抛出异常": "def check(n):\n    if n < 0:\n        raise ValueError(\"不能为负数\")",
  "读写文本文件": "with open(\"note.txt\", encoding=\"utf-8\") as f:\n    text = f.read()",
  "with 语句": "with open(\"note.txt\", \"w\", encoding=\"utf-8\") as f:\n    f.write(\"你好\")",
  "读写 JSON": "import json\ntext = json.dumps({\"name\": \"小林\"}, ensure_ascii=False)\ndata = json.loads(text)",
  "类与对象": "class Dog:\n    def bark(self):\n        return \"汪\"\n\ndog = Dog()",
  "构造方法": "class Person:\n    def __init__(self, name):\n        self.name = name",
  "实例方法": "class Counter:\n    def __init__(self):\n        self.n = 0\n\n    def increment(self):\n        self.n += 1",
  "魔法方法": "class Box:\n    def __init__(self, items):\n        self.items = items\n\n    def __len__(self):\n        return len(self.items)",
  "实例属性与类属性": "class Person:\n    species = \"人类\"\n\n    def __init__(self, name):\n        self.name = name",
  "封装": "class Account:\n    def __init__(self):\n        self._balance = 0\n\n    def deposit(self, amount):\n        self._balance += amount",
  "继承": "class Animal:\n    def speak(self):\n        return \"声音\"\n\nclass Dog(Animal):\n    pass",
  "方法重写": "class Dog(Animal):\n    def speak(self):\n        return \"汪\"",
  "多继承": "class Reader:\n    pass\n\nclass Writer:\n    pass\n\nclass File(Reader, Writer):\n    pass",
  "多态": "for animal in animals:\n    print(animal.speak())",
  "鸭子类型": "def speak(animal):\n    return animal.speak()",
  "抽象类 ABC": "from abc import ABC, abstractmethod\n\nclass Shape(ABC):\n    @abstractmethod\n    def area(self):\n        pass",
  "类型标注": "def add(a: int, b: int) -> int:\n    return a + b",
  "用 pytest 写测试": "def test_add():\n    assert 2 + 3 == 5",
  "async / await": "import asyncio\n\nasync def main():\n    await asyncio.sleep(1)\n\nasyncio.run(main())",
  "asyncio 并发任务": "import asyncio\n\nasync def main():\n    await asyncio.gather(asyncio.sleep(1), asyncio.sleep(2))\n\nasyncio.run(main())"
};

/* 逐行渲染代码，保留空格并为 Python 语法着色。 */
function renderCodeLines(parent, source, language) {
  source = source.replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  const rows = lines.map((line, i) => {
    const row = parent.appendChild(document.createElement("div"));
    row.className = "skill-code-line";
    const number = row.appendChild(document.createElement("span"));
    number.className = "skill-code-number";
    number.setAttribute("aria-hidden", "true");
    number.textContent = String(i + 1);
    const code = row.appendChild(document.createElement("code"));
    code.className = "skill-code-text";
    return code;
  });
  const keywords = new Set("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case".split(" "));
  const builtins = new Set("abs all any bool dict enumerate float int len list map max min next print range round set str sum super tuple type zip open input iter".split(" "));
  const pattern = /("""[\s\S]*?"""|'''[\s\S]*?'''|#[^\n]*|(?:[fFrRbBuU]{0,2})(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z_0-9]*\b|[=+*%<>!\/\-]+)/g;
  let line = 0;
  const append = (value, cls) => {
    const parts = value.split("\n");
    parts.forEach((part, i) => {
      if (i) line++;
      if (!part || !rows[line]) return;
      if (cls) {
        const token = rows[line].appendChild(document.createElement("span"));
        token.className = "skill-token-" + cls;
        token.textContent = part;
      } else rows[line].appendChild(document.createTextNode(part));
    });
  };
  if (language.toLowerCase() !== "python" && language.toLowerCase() !== "py") {
    append(source, "");
    return;
  }
  let end = 0;
  let previous = "";
  for (const match of source.replace(/\r\n/g, "\n").matchAll(pattern)) {
    const token = match[0];
    append(source.slice(end, match.index), "");
    let cls = "";
    if (token.startsWith("#")) cls = "comment";
    else if (/^[fFrRbBuU]{0,2}["']/.test(token)) cls = "string";
    else if (/^\d/.test(token)) cls = "number";
    else if (keywords.has(token)) cls = "keyword";
    else if (builtins.has(token)) cls = "builtin";
    else if (previous === "def" || previous === "class") cls = "name";
    else if (/^[=+*%<>!\/\-]/.test(token)) cls = "operator";
    append(token, cls);
    previous = token;
    end = match.index + token.length;
  }
  append(source.replace(/\r\n/g, "\n").slice(end), "");
}

function splitKnowledgeBlocks(nested) {
  const blocks = { 概念说明: "", 示例: "", 学习记录: "" };
  let current = "学习记录";
  for (const line of nested.split("\n")) {
    const heading = line.match(/^###\s+(概念说明|示例|学习记录)\s*$/);
    if (heading) current = heading[1];
    else blocks[current] += line + "\n";
  }
  for (const key of Object.keys(blocks)) blocks[key] = blocks[key].trim();
  return blocks;
}

function splitRecordEntries(text) {
  if (!text.trim()) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const entries = [];
  let current = [], fence = "", explicit = false;
  const flush = () => {
    const value = current.join("\n").trim();
    if (value) entries.push(value);
    current = [];
  };
  for (const line of lines) {
    const marker = line.match(/^\s*(```|~~~)/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = "";
      current.push(line);
      continue;
    }
    if (!fence && /^#### 记录\s*$/.test(line)) {
      flush(); explicit = true; continue;
    }
    if (!fence && !explicit && /^[-*+]\s+/.test(line)) {
      flush(); current.push(line.replace(/^[-*+]\s+/, ""));
    } else current.push(line);
  }
  flush();
  return entries;
}

/* 动效只作用于技能树视图，动画完成后清理临时元素。 */
function motionAnchor(el) {
  if (!el?.isConnected) return null;
  const r = el.getBoundingClientRect();
  return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
}
function travelSkillIcon(from, target, color) {
  const to = motionAnchor(target);
  if (!from || !to || !Element.prototype.animate) return;
  const ghost = document.body.appendChild(document.createElement("span"));
  ghost.className = "skill-motion-traveler";
  ghost.style.setProperty("--skill-motion-color", color || "#8984ef");
  setIcon(ghost, "book-open");
  const dx = to.x - from.x, dy = to.y - from.y;
  const lift = Math.min(70, Math.hypot(dx, dy) * .18);
  ghost.style.left = from.x + "px";
  ghost.style.top = from.y + "px";
  const animation = ghost.animate([
    { transform: "translate(-50%, -50%) scale(1)", opacity: .95 },
    { transform: `translate(calc(-50% + ${dx * .5}px), calc(-50% + ${dy * .5 - lift}px)) scale(1.18)`, opacity: 1, offset: .5 },
    { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(.65)`, opacity: 0 }
  ], { duration: 380, easing: "cubic-bezier(.2,.75,.25,1)" });
  animation.finished.then(() => ghost.remove(), () => ghost.remove());
}
function resizeSkillPanel(el, previousHeight) {
  if (!el?.animate || !el.isConnected) return;
  const height = el.getBoundingClientRect().height;
  if (Math.abs(height - previousHeight) < 2) return;
  const motion = el.animate([
    { height: previousHeight + "px", overflow: "hidden" },
    { height: height + "px", overflow: "hidden" }
  ], { duration: 260, easing: "cubic-bezier(.2,.75,.25,1)" });
  motion.finished.catch(() => {});
}
async function removeSkillPanel(el) {
  if (!el.animate) return;
  const height = el.getBoundingClientRect().height;
  const motion = el.animate([
    { height: height + "px", opacity: 1, overflow: "hidden" },
    { height: height + "px", opacity: 0, offset: .45, overflow: "hidden" },
    { height: "0px", paddingTop: "0px", paddingBottom: "0px", marginTop: "0px", marginBottom: "0px", borderWidth: "0px", opacity: 0, overflow: "hidden" }
  ], { duration: 320, easing: "cubic-bezier(.2,.75,.25,1)", fill: "forwards" });
  try { await motion.finished; } catch {}
  return motion;
}
function pulseSkillState(el) {
  if (!el?.animate) return;
  el.animate([
    { filter: "brightness(1.5)", scale: ".96" },
    { filter: "brightness(1.2)", scale: "1.035", offset: .48 },
    { filter: "brightness(1)", scale: "1" }
  ], { duration: 440, easing: "cubic-bezier(.2,.8,.2,1)" });
}

class SkillTopicView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; }
  getViewType() { return TOPIC_VIEW; }
  getDisplayText() { return this.page?.name || "知识列表"; }
  getIcon() { return "list-ordered"; }
  getState() { return { ...this.page, selected: this.selected }; }
  async setState(state, result) {
    this.page = state;
    this.selected = state.selected || null;
    await super.setState(state, result);
    if (this.contentEl) await this.render();
  }
  async onOpen() {
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file.path === this.page?.path && !this.selected) this.refreshCardStates(file);
    }));
    await this.render();
  }
  async refreshCardStates(file) {
    const text = await this.app.vault.read(file);
    if (this.selected || file.path !== this.page?.path) return;
    const section = topicSection(text, this.page.heading);
    if (!section) return;
    const states = new Map(section.items.map((item) => [item.key, item.state]));
    for (const card of this.contentEl.querySelectorAll(".skill-board-card")) {
      const state = states.get(card.dataset.itemKey);
      if (!state || card.classList.contains(STATE_CLASS[state])) continue;
      card.classList.remove(...Object.values(STATE_CLASS));
      card.classList.add(STATE_CLASS[state]);
      card.setAttribute("aria-label", card.dataset.itemName + "，" + state);
      pulseSkillState(card);
    }
  }
  async render() {
    const root = this.contentEl;
    root.replaceChildren();
    root.classList.add("skill-topic-page");
    const page = this.page;
    if (!page?.path) return;
    const file = this.app.vault.getFileByPath(page.path);
    if (!file) { root.textContent = "找不到原笔记"; return; }
    const text = await this.app.vault.read(file);
    const section = topicSection(text, page.heading);
    if (!section) { root.textContent = "找不到主题"; return; }
    if (this.selected) {
      const item = section.items.find((i) => i.key === this.selected.key && i.line === this.selected.line)
        || section.items.find((i) => i.key === this.selected.key);
      if (item) return this.renderDetail(root, file, item, text);
      this.selected = null;
      this.editing = false;
    }
    const make = (parent, tag, cls, text) => {
      const el = parent.appendChild(document.createElement(tag));
      if (cls) el.className = cls;
      if (text) el.textContent = text;
      return el;
    };
    const wrap = make(root, "div", "skill-topic-wrap");
    make(wrap, "div", "skill-topic-eyebrow", "技能笔记 / 知识列表");
    make(wrap, "h1", "skill-topic-title", page.name);
    const toolbar = make(wrap, "div", "skill-topic-toolbar");
    make(toolbar, "span", "skill-topic-count", section.items.length + " 个知识点");
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const write = async (fn, done) => {
      try {
        await this.app.vault.process(file, fn);
        done?.();
        await this.render();
      } catch (e) { new Notice("保存失败：" + e.message); }
    };
    const list = make(wrap, "div", "skill-topic-board");
    for (const [index, item] of section.items.entries()) {
      const card = make(list, "button", "skill-board-card " + STATE_CLASS[item.state]);
      card.dataset.itemKey = item.key;
      card.dataset.itemName = item.name;
      card.setAttribute("aria-label", item.name + "，" + item.state);
      card.style.setProperty("--skill-order", String(Math.min(index, 7)));
      const top = make(card, "div", "skill-board-top");
      const icon = make(top, "span", "skill-board-icon");
      setIcon(icon, "book-open");
      make(top, "span", "skill-board-number", String(index + 1).padStart(2, "0"));
      make(card, "strong", "skill-board-title", item.name);
      make(card, "span", "skill-board-description", KNOWLEDGE_GUIDES[item.name] || "打开查看知识页面");
      card.onpointermove = (e) => {
        const r = card.getBoundingClientRect();
        card.style.setProperty("--skill-pointer-x", (e.clientX - r.left) + "px");
        card.style.setProperty("--skill-pointer-y", (e.clientY - r.top) + "px");
      };
      card.onclick = async () => {
        const from = motionAnchor(icon);
        const color = getComputedStyle(card).getPropertyValue("--skill-state-color").trim();
        this.selected = { key: item.key, line: item.line };
        await this.render();
        travelSkillIcon(from, this.contentEl.querySelector(".skill-detail-wrap .skill-topic-title"), color);
      };
    }
    const addArea = make(wrap, "div", "skill-topic-add-area");
    const trigger = make(addArea, "button", "skill-topic-add-trigger");
    const plus = make(trigger, "span", "skill-topic-add-icon");
    setIcon(plus, "plus");
    make(trigger, "span", "", "添加知识点");
    trigger.type = "button";
    trigger.setAttribute("aria-expanded", "false");
    const form = make(addArea, "form", "skill-topic-add");
    form.hidden = true;
    const name = make(form, "input", "");
    name.placeholder = "输入知识点名称";
    name.setAttribute("aria-label", "知识点名称");
    const add = make(form, "button", "skill-topic-add-submit", "添加");
    add.type = "submit";
    const cancel = make(form, "button", "skill-topic-add-cancel");
    setIcon(cancel, "x");
    cancel.type = "button";
    cancel.setAttribute("aria-label", "取消添加");
    const closeAdd = () => {
      form.hidden = true; trigger.hidden = false;
      trigger.setAttribute("aria-expanded", "false");
      name.value = ""; trigger.focus();
    };
    trigger.onclick = () => {
      trigger.hidden = true; form.hidden = false;
      trigger.setAttribute("aria-expanded", "true"); name.focus();
    };
    cancel.onclick = closeAdd;
    form.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); closeAdd(); } };
    form.onsubmit = (e) => {
      e.preventDefault();
      const value = name.value.trim();
      if (!value || /[\r\n]/.test(value)) return;
      write((raw) => {
        const eol = raw.includes("\r\n") ? "\r\n" : "\n";
        const ls = raw.split(eol);
        const parsed = splitFrontmatter(raw, parseYaml);
        let start = parsed.offset;
        if (page.heading) {
          start = ls.findIndex((l, i) => i >= parsed.offset && l.match(/^##\s+(.+?)\s*#*\s*$/)?.[1] === page.heading);
          if (start < 0) throw new Error("找不到主题");
          start++;
        }
        let end = start;
        while (end < ls.length && !/^##\s+/.test(ls[end])) end++;
        while (end > start && !ls[end - 1].trim()) end--;
        ls.splice(end, 0, "- " + value + " #未学");
        return ls.join(eol);
      });
    };
  }
  async renderDetail(root, file, item, text) {
    const make = (parent, tag, cls, text) => {
      const el = parent.appendChild(document.createElement(tag));
      if (cls) el.className = cls;
      if (text) el.textContent = text;
      return el;
    };
    const wrap = make(root, "div", "skill-topic-wrap skill-detail-wrap");
    const nav = make(wrap, "div", "skill-detail-nav");
    const back = make(nav, "button", "", "‹ 返回 " + this.page.name);
    back.onclick = async () => {
      const from = motionAnchor(wrap.querySelector(".skill-topic-title"));
      const key = item.key;
      this.selected = null;
      await this.render();
      const card = [...this.contentEl.querySelectorAll(".skill-board-card")].find(el => el.dataset.itemKey === key);
      travelSkillIcon(from, card?.querySelector(".skill-board-icon"), card && getComputedStyle(card).getPropertyValue("--skill-state-color").trim());
    };
    make(wrap, "div", "skill-topic-eyebrow", this.page.name + " / 知识模块");
    make(wrap, "h1", "skill-topic-title", item.name);
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const { at, end } = itemRange(lines, item);
    const nested = lines.slice(at + 1, end).map((l) => l.replace(/^(?:\t| {2,4})/, "")).join("\n");
    const blocks = { 概念说明: "", 示例: "", 学习记录: "" };
    let current = "学习记录";
    for (const line of nested.split("\n")) {
      const heading = line.match(/^###\s+(概念说明|示例|学习记录)\s*$/);
      if (heading) current = heading[1];
      else blocks[current] += line + "\n";
    }
    for (const key of Object.keys(blocks)) blocks[key] = blocks[key].trim();
    const concept = make(wrap, "section", "skill-concept-box");
    make(concept, "div", "skill-block-label", "概念说明");
    make(concept, "p", "", blocks.概念说明 || KNOWLEDGE_GUIDES[item.name] || "暂无概念说明。");
    const example = blocks.示例 || (file.path.startsWith("技能/Python/") ? PYTHON_EXAMPLES[item.name] : "");
    if (example) {
      const box = make(wrap, "section", "skill-example-box");
      const head = make(box, "div", "skill-example-head");
      make(head, "span", "skill-block-label", "示例");
      const value = blocks.示例 || example;
      const copy = make(head, "button", "", "复制");
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(code); new Notice("已复制"); }
        catch { new Notice("复制失败"); }
      };
      const fence = value.match(/^```(\w*)\n([\s\S]*?)\n```\s*$/);
      const language = fence?.[1] || (file.path.startsWith("技能/Python/") ? "python" : "text");
      const code = fence ? fence[2] : value;
      make(head, "span", "skill-code-language", language);
      const pre = make(box, "div", "skill-code-editor");
      renderCodeLines(pre, code, language);
    }
    const records = make(wrap, "section", "skill-record-box");
    const header = make(records, "div", "skill-record-head");
    make(header, "div", "skill-block-label", "学习记录");
    const plus = make(header, "button", "skill-record-plus", "+");
    plus.setAttribute("aria-label", "添加学习记录");
    const entries = splitRecordEntries(blocks.学习记录);
    const saveEntries = async (change) => {
      try {
        await this.app.vault.process(file, (raw) => {
          const eol = raw.includes("\r\n") ? "\r\n" : "\n";
          const ls = raw.split(eol);
          const range = itemRange(ls, item);
          const nested = ls.slice(range.at + 1, range.end).map((l) => l.replace(/^(?:\t| {2,4})/, "")).join("\n");
          const fresh = splitKnowledgeBlocks(nested);
          const latest = splitRecordEntries(fresh.学习记录);
          if (JSON.stringify(latest) !== JSON.stringify(entries)) throw new Error("记录已变化，请刷新后重试");
          const before = [...latest];
          change(latest);
          const changed = latest.findIndex((entry, i) => entry !== before[i]);
          this.pendingRecordMotion = latest.length >= before.length && changed >= 0 ? changed : null;
          const sections = [];
          for (const title of ["概念说明", "示例"]) if (fresh[title]) sections.push("### " + title + "\n\n" + fresh[title]);
          if (latest.length) sections.push("### 学习记录\n\n" + latest.map((entry) => "#### 记录\n\n" + entry).join("\n\n"));
          const body = sections.join("\n\n");
          const replacement = body ? body.split("\n").map((l) => l ? "\t" + l : "") : [];
          ls.splice(range.at + 1, range.end - range.at - 1, ...replacement);
          return ls.join(eol);
        });
        await this.render();
        return true;
      } catch (error) { new Notice("保存失败：" + error.message); return false; }
    };
    const editor = (parent, initial, submit, cancel) => {
      const form = make(parent, "form", "skill-record-form");
      const input = make(form, "textarea", "skill-detail-editor");
      input.value = initial;
      input.placeholder = "输入学习记录";
      const buttons = make(form, "div", "skill-record-buttons");
      const cancelButton = make(buttons, "button", "", "取消");
      cancelButton.type = "button";
      cancelButton.onclick = cancel;
      const save = make(buttons, "button", "mod-cta", "保存");
      save.type = "submit";
      input.onkeydown = (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          form.requestSubmit();
        }
        if (e.key === "Escape") { e.preventDefault(); cancel(); }
      };
      form.onsubmit = async (e) => {
        e.preventDefault();
        const value = input.value.trim();
        if (!value) return;
        save.disabled = true;
        const ok = await submit(value);
        if (!ok) save.disabled = false;
      };
      input.focus();
      return form;
    };
    for (const [index, entry] of entries.entries()) {
      const card = make(records, "article", "skill-record-card");
      card.style.setProperty("--skill-order", String(Math.min(index, 6)));
      if (this.pendingRecordMotion === index) card.classList.add("is-just-saved");
      const content = make(card, "div", "skill-record-content markdown-rendered");
      await MarkdownRenderer.render(this.app, entry, content, file.path, this);
      const tools = make(card, "div", "skill-record-actions");
      const edit = make(tools, "button", "clickable-icon");
      setIcon(edit, "pencil");
      edit.title = "编辑记录";
      edit.setAttribute("aria-label", "编辑记录");
      const remove = make(tools, "button", "clickable-icon");
      setIcon(remove, "trash-2");
      remove.title = "删除记录";
      remove.setAttribute("aria-label", "删除记录");
      let armed = false;
      let resetTimer;
      let originalEdit;
      const resetDelete = () => {
        clearTimeout(resetTimer);
        armed = false;
        card.classList.remove("is-delete-armed");
        edit.replaceChildren(); setIcon(edit, "pencil");
        edit.title = "编辑记录"; edit.setAttribute("aria-label", "编辑记录");
        edit.onclick = originalEdit;
        remove.replaceChildren(); setIcon(remove, "trash-2");
        remove.title = "删除记录"; remove.setAttribute("aria-label", "删除记录");
      };
      remove.onclick = async () => {
        if (armed) {
          clearTimeout(resetTimer);
          remove.disabled = true; edit.disabled = true;
          card.classList.add("is-removing");
          const motion = await removeSkillPanel(card);
          const ok = await saveEntries((list) => list.splice(index, 1));
          if (!ok) {
            motion?.cancel();
            card.classList.remove("is-removing");
            remove.disabled = false; edit.disabled = false; resetDelete();
          }
          return;
        }
        if (card.querySelector("form")) return;
        armed = true;
        card.classList.add("is-delete-armed");
        remove.replaceChildren(); setIcon(remove, "check");
        remove.title = "再次点击确认删除"; remove.setAttribute("aria-label", "确认删除记录");
        edit.replaceChildren(); setIcon(edit, "x");
        edit.title = "取消删除"; edit.setAttribute("aria-label", "取消删除");
        edit.onclick = resetDelete;
        resetTimer = setTimeout(resetDelete, 5000);
      };
      edit.onclick = () => {
        if (card.querySelector("form")) return;
        const height = card.getBoundingClientRect().height;
        content.hidden = true;
        tools.hidden = true;
        editor(card, entry, (value) => saveEntries((list) => { list[index] = value; }), () => {
          const height = card.getBoundingClientRect().height;
          card.querySelector("form")?.remove();
          content.hidden = false;
          tools.hidden = false;
          resizeSkillPanel(card, height);
        });
        resizeSkillPanel(card, height);
      };
      originalEdit = edit.onclick;
    }
    this.pendingRecordMotion = null;
    if (!entries.length) make(records, "div", "skill-record-empty", "还没有记录");
    plus.onclick = () => {
      if (records.querySelector(".skill-record-form")) return;
      const form = editor(records, "", (value) => saveEntries((list) => list.push(value)), () => form.remove());
    };
  }
}

module.exports = class SkillTreePlugin extends Plugin {
  async onload() {
    const data = await this.loadData();
    this.topicStates = { ...data?.topicStates };
    this.folds = { ...data?.folds }; // 恢复上次展开和收起状态 // 收起、展开的状态，存在插件自己的 data.json 里
    this.registerEditorExtension(stateTagColors());
    this.registerView(VIEW_TYPE, (leaf) => new SkillTreeView(leaf, this));
    this.registerView(TOPIC_VIEW, (leaf) => new SkillTopicView(leaf, this));
    this.rawLeaves = new WeakMap();
    const scheduleTopicRoute = () => {
      // 文件打开事件可能早于 MarkdownView 完成挂载。
      for (const delay of [0, 80, 250]) {
        window.setTimeout(() => {
          if (this.unloading) return;
          const leaf = this.app.workspace.activeLeaf;
          if (leaf?.view instanceof MarkdownView && leaf.view.file) {
            this.routeTopic(leaf.view.file).catch((error) => console.error("技能树：打开卡片失败", error));
          }
        }, delay);
      }
    };
    this.registerEvent(this.app.workspace.on("file-open", scheduleTopicRoute));
    this.registerEvent(this.app.workspace.on("active-leaf-change", scheduleTopicRoute));
    this.registerEvent(this.app.workspace.on("layout-change", scheduleTopicRoute));
    this.app.workspace.onLayoutReady(scheduleTopicRoute);
    this.addRibbonIcon("trees", "打开技能树", () => this.open());
    this.addCommand({ id: "open", name: "打开技能树", callback: () => this.open() });
  }

  onunload() { this.unloading = true; }

  async routeTopic(file) {
    if (file.extension !== "md" || !file.path.startsWith(SKILL_DIR + "/")) return;
    const leaf = this.app.workspace.activeLeaf;
    if (!leaf) return;
    if (this.rawLeaves.get(leaf) === file.path) return;
    this.rawLeaves.delete(leaf);
    if (!(leaf.view instanceof MarkdownView) || leaf.view.file?.path !== file.path) return;
    const parts = file.path.split("/");
    const isTopic = parts.length >= 3 && file.basename !== parts[1];
    const text = await this.app.vault.cachedRead(file);
    const section = topicSection(text, "");
    if (!isTopic && !section?.items.length) return;
    if (this.app.workspace.activeLeaf !== leaf || !(leaf.view instanceof MarkdownView) || leaf.view.file?.path !== file.path) return;
    await leaf.setViewState({ type: TOPIC_VIEW, active: true, state: {
      path: file.path, heading: "", name: isTopic ? topicName(file.basename) : file.basename
    } });
  }

  async openSource(page) {
    const file = this.app.vault.getFileByPath(page.path);
    if (!file) return;
    const leaf = this.app.workspace.getLeaf("tab");
    this.rawLeaves.set(leaf, file.path);
    try { await leaf.openFile(file); }
    catch (error) { this.rawLeaves.delete(leaf); throw error; }
    await this.app.workspace.revealLeaf(leaf);
  }

  async openTopic(topic) {
    const { workspace } = this.app;
    const selected = topic.key ? { key: topic.key, line: topic.line } : null;
    const name = topic.key ? topic.topic : topic.name;
    const existing = workspace.getLeavesOfType(TOPIC_VIEW).find((leaf) => {
      const page = leaf.view.getState();
      return page.path === topic.path && (page.heading || "") === (topic.heading || "");
    });
    const leaf = existing || workspace.getLeaf("tab");
    if (!existing) await leaf.setViewState({ type: TOPIC_VIEW, active: true, state: {
      path: topic.path, heading: topic.heading || "", name, selected
    } });
    else {
      leaf.view.selected = selected;
      await leaf.view.render();
    }
    await workspace.revealLeaf(leaf);
  }

  async setSelectionState(targets, state) {
    if (!STATES.includes(state)) return;
    const files = new Map();
    for (const target of targets) {
      if (target.type === "topic") {
        this.topicStates[topicStateKey(target.path, target.heading, target.name)] = state;
      } else {
        if (!files.has(target.path)) files.set(target.path, []);
        files.get(target.path).push(target);
      }
    }
    for (const [path, items] of files) {
      const file = this.app.vault.getFileByPath(path);
      if (!file) throw new Error("找不到笔记：" + path);
      await this.app.vault.process(file, (raw) => {
        const eol = raw.includes("\r\n") ? "\r\n" : "\n";
        let lines = raw.split(eol);
        for (const item of items) {
          if (item.type === "property") {
            const changed = toggleProperty(lines.join(eol));
            lines = changed.split(eol);
            const end = lines.indexOf("---", 1);
            const at = lines.findIndex((l, i) => i > 0 && i < end && /^状态\s*:/.test(l));
            if (at >= 0) {
              let stop = at + 1;
              while (stop < end && /^\s*-\s/.test(lines[stop])) stop++;
              lines.splice(at, stop - at, "状态: " + state);
            }
          } else {
            const { at } = itemRange(lines, item);
            lines[at] = lines[at].replace(/(^|\s)#(掌握|熟悉|未学)(?=\s|$)/g, "$1").trimEnd() + " #" + state;
          }
        }
        return lines.join(eol);
      });
    }
    await this.saveData({ folds: this.folds, topicStates: this.topicStates });
    const views = this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view);
    await Promise.all(views.map((v) => v instanceof SkillTreeView && v.update()));
  }

  async toggleTopic(topic) {
    const key = topicStateKey(topic.path, topic.heading, topic.name);
    this.topicStates[key] = nextState(this.topicStates[key] || topic.state || "未学");
    try {
      await this.saveData({ folds: this.folds, topicStates: this.topicStates });
      const views = this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view);
      await Promise.all(views.map((v) => v instanceof SkillTreeView && v.update()));
    } catch (e) { new Notice("保存主题状态失败：" + e.message); }
  }

  async saveFolds(changes) {
    Object.assign(this.folds, changes);
    const views = this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view);
    await Promise.all(views.map((v) => v instanceof SkillTreeView && v.update()));
    try {
      await this.saveData({ folds: this.folds, topicStates: this.topicStates });
    } catch (e) {
      console.error("技能树：保存展开状态失败", e);
      new Notice(`没能记住展开状态：${e.message}`);
    }
  }

  async open() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
  }
};
