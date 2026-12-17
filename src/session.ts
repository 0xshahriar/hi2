import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ChatMessage, LLMProvider, SessionNode } from "./types.ts";
import { estimateTokens } from "./ui.ts";

export interface SessionSummary {
  sessionId: string;
  nodes: number;
  updatedAt: string;
  preview: string;
}

/**
 * Pi-style tree-structured session store with branch-preserving context compaction.
 */
export class SessionTree {
  readonly sessionsDir: string;
  readonly sessionId: string;
  readonly filePath: string;
  private nodes: Map<string, SessionNode> = new Map();
  private headId: string | null = null;

  constructor(sessionsDir: string, sessionId?: string) {
    this.sessionsDir = sessionsDir;
    this.sessionId = sessionId || `s_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    this.filePath = path.join(sessionsDir, `${this.sessionId}.jsonl`);
  }

  static async listSessions(sessionsDir: string): Promise<SessionSummary[]> {
    try {
      const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
      const results: SessionSummary[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const full = path.join(sessionsDir, entry.name);
        const raw = await fs.readFile(full, "utf8");
        const lines = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (lines.length === 0) continue;
        const last = JSON.parse(lines[lines.length - 1]) as SessionNode;
        const firstUser = lines
          .map((l) => JSON.parse(l) as SessionNode)
          .find((n) => n.message.role === "user");
        results.push({
          sessionId: entry.name.slice(0, -".jsonl".length),
          nodes: lines.length,
          updatedAt: last.timestamp,
          preview: (firstUser?.message.content || last.message.content || "").replace(/\s+/g, " ").slice(0, 60),
        });
      }
      return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    } catch {
      return [];
    }
  }

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const node = JSON.parse(trimmed) as SessionNode;
        this.nodes.set(node.id, node);
        this.headId = node.id;
      }
    } catch {
      // Fresh session
    }
  }

  getHeadId(): string | null {
    return this.headId;
  }

  getNode(id: string): SessionNode | undefined {
    return this.nodes.get(id);
  }

  listNodes(): SessionNode[] {
    return [...this.nodes.values()];
  }

  async append(message: ChatMessage, label?: string, compacted?: boolean): Promise<SessionNode> {
    const id = `n_${(this.nodes.size + 1).toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
    const node: SessionNode = {
      id,
      parentId: this.headId,
      timestamp: new Date().toISOString(),
      ...(label ? { label } : {}),
      ...(compacted ? { compacted } : {}),
      message,
    };
    this.nodes.set(id, node);
    this.headId = id;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.appendFile(this.filePath, `${JSON.stringify(node)}\n`, "utf8");
    return node;
  }

  checkout(nodeId: string | null): boolean {
    if (nodeId === null) {
      this.headId = null;
      return true;
    }
    const match = this.findByPrefix(nodeId);
    if (!match) return false;
    this.headId = match.id;
    return true;
  }

  findByPrefix(prefix: string): SessionNode | undefined {
    if (this.nodes.has(prefix)) return this.nodes.get(prefix);
    for (const node of this.nodes.values()) {
      if (node.id.startsWith(prefix)) return node;
    }
    return undefined;
  }

  /**
   * Returns active branch messages from the latest compacted checkpoint (or root) to current head.
   */
  getActiveMessages(): ChatMessage[] {
    const pathNodes: SessionNode[] = [];
    let cursor = this.headId;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const node = this.nodes.get(cursor);
      if (!node) break;
      pathNodes.push(node);
      if (node.compacted) break; // Stop walking past a compacted summary checkpoint
      cursor = node.parentId;
    }
    return pathNodes.reverse().map((n) => n.message);
  }

  estimateActiveTokens(): number {
    return this.getActiveMessages().reduce((sum, m) => sum + estimateTokens(m.content || ""), 0);
  }

  /**
   * Summarizes the active branch into a single branch-preserving compacted checkpoint node.
   * Original history remains intact in the tree for /tree and /branch!
   */
  async compact(provider: LLMProvider, signal?: AbortSignal): Promise<{ summary: string; beforeMessages: number }> {
    const active = this.getActiveMessages();
    if (active.length < 2) {
      return { summary: "(nothing to compact)", beforeMessages: active.length };
    }

    const transcript = active
      .map((m) => `[${m.role}${m.toolName ? `:${m.toolName}` : ""}] ${m.content.slice(0, 600)}`)
      .join("\n");

    const res = await provider.chat(
      [
        {
          role: "system",
          content:
            "You are SESSION_COMPACTOR. Produce a crisp, high-signal summary of the conversation, preserving file paths, decisions, and pending goals in <= 12 bullet points.",
        },
        { role: "user", content: `Compact this session history:\n\n${transcript}` },
      ],
      [],
      { signal }
    );

    const summary = res.content.trim() || "Compacted earlier session context.";
    await this.append(
      { role: "assistant", content: `[Compacted Context]\n${summary}` },
      "compacted",
      true
    );
    return { summary, beforeMessages: active.length };
  }

  renderTree(): string {
    if (this.nodes.size === 0) return "(empty session tree)";
    const children = new Map<string | null, SessionNode[]>();
    for (const node of this.nodes.values()) {
      const list = children.get(node.parentId) || [];
      list.push(node);
      children.set(node.parentId, list);
    }

    const lines: string[] = [`Session: ${this.sessionId}`];
    const visit = (parentId: string | null, prefix: string) => {
      const list = children.get(parentId) || [];
      list.forEach((node, idx) => {
        const isLast = idx === list.length - 1;
        const connector = isLast ? "└─ " : "├─ ";
        const headMark = node.id === this.headId ? " *HEAD*" : "";
        const preview = (node.message.content || `[${node.message.toolCalls?.length || 0} tool calls]`)
          .replace(/\s+/g, " ")
          .slice(0, 64);
        const label = node.label ? ` [${node.label}]` : "";
        lines.push(`${prefix}${connector}${node.id} (${node.message.role})${label}${headMark}: ${preview}`);
        visit(node.id, prefix + (isLast ? "   " : "│  "));
      });
    };
    visit(null, "");
    return lines.join("\n");
  }
}
