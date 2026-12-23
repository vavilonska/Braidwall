import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { CodeAnswer, CodeEdge, CodeExplore, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../model.ts';

interface Findings {
  mode: NonNullable<CodeExplore['mode']>;
  coverage: string;
  roots: CodeSymbol[];
  edges: CodeEdge[];
  outcome: CodeAnswer['outcome'];
  truncated: boolean;
}

// A literal tokenizer sentinel in a repository is ordinary text, not a control token.
const plainText = { disallowedSpecial: new Set<string>() };

export function answer(graph: GraphView, input: CodeExplore, allowSource: boolean, result: Findings): CodeAnswer {
  const { mode, coverage, roots, edges, outcome } = result;
  const budget = input.budget ?? (mode === 'quick' ? 512 : 1200);
  let truncated = result.truncated;
  const numbers = new Map<string, number>();

  function compact(value: string, length: number) {
    if (value.length > length) {
      truncated = true;
      value = value.slice(0, length).toWellFormed() + '…';
    }
    return value.replace(/\s+/g, ' ').trim();
  }

  function location(node: CodeSymbol, focus = false) {
    const number = numbers.size + 1;
    numbers.set(node.id, number);
    // Stable ids are actionable for the query's anchors and precise handoffs.
    // Intermediate hops are already addressable by path:line.
    const handle = focus || mode === 'precise' ? ` symbol=${node.id}` : '';
    const label = `#${number} ${compact(node.name, 96)} ${node.path}:${node.line} ${node.kind} [${node.evidence}]${handle}`;
    // A very long path should not evict the only usable handle for a follow-up.
    if (number === 1 && countTokens(label, plainText) + used > budget) {
      truncated = true;
      return `#1 [${node.evidence}] symbol=${node.id}`;
    }
    return label;
  }

  function relation(edge: CodeEdge) {
    const from = graph.nodes.get(edge.source)!, to = graph.nodes.get(edge.target)!;
    let row = '';
    if (!numbers.has(from.id)) row += location(from) + '\n';
    if (!numbers.has(to.id)) row += location(to) + '\n';
    const site = edge.line ? `:L${edge.line}` : '';
    return row + `#${numbers.get(from.id)}${site} → #${numbers.get(to.id)} ${edge.kind} [${edge.evidence}]`;
  }

  function* details() {
    for (const node of roots) yield location(node, true);
    // Keep the nearest evidence ahead of long comments and source excerpts.
    const first = Math.min(4, edges.length);
    for (let i = 0; i < first; i++) yield relation(edges[i]);
    if (allowSource) {
      for (const node of roots) {
        const ref = `#${numbers.get(node.id)}`;
        if (node.signature) yield `${ref} 签名 ${compact(node.signature, 320)}`;
        if (node.doc) yield `${ref} 注释 ${compact(node.doc, 240)}`;
      }
      if (input.source) {
        if (roots.length > 2) truncated = true;
        for (const node of roots.slice(0, 2)) {
          const text = graph.source(node.path);
          const limit = node.line + (input.sourceLines ?? 3) - 1;
          const last = node.kind === 'file' ? limit : Math.min(node.end, limit);
          const heading = `#${numbers.get(node.id)} 源码片段`;
          let start = 0, shown = false;
          for (let line = 1; text && line <= last && start < text.length; line++) {
            const end = text.indexOf('\n', start);
            if (line >= node.line) {
              const stop = end < 0 ? text.length : end;
              const cut = stop > start + 240;
              if (cut) truncated = true;
              const content = text.slice(start, Math.min(stop, start + 240)).toWellFormed().trimEnd();
              yield `${shown ? '' : heading + '\n'}${line} | ${content}${cut ? '…' : ''}`;
              shown = true;
            }
            if (end < 0) break;
            start = end + 1;
          }
          if (!shown) yield `${heading}不可用，请按行号在本地查看。`;
        }
      }
    }
    for (let i = first; i < edges.length; i++) yield relation(edges[i]);
  }

  const blocks = [`${mode} · 覆盖 ${graph.files.size} 文件 · ${coverage}`];
  let used = countTokens(blocks[0], plainText);
  for (const block of details()) {
    used += countTokens('\n' + block, plainText);
    if (used > budget) {
      truncated = true;
      break;
    }
    blocks.push(block);
  }
  // BPE can merge across block boundaries. Measure the final text including the
  // omission notice, dropping whole records rather than cutting an id or a path.
  for (;;) {
    const text = blocks.join('\n') + (truncated ? '\n…已截断，可按 symbol 缩小范围。' : '');
    const tokens = countTokens(text, plainText);
    if (tokens <= budget) {
      return { revision: graph.revision, workspace: input.workspace, text, tokens, outcome, truncated };
    }
    truncated = true;
    blocks.pop();
  }
}
