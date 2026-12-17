import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ToolDefinition } from "./types.ts";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 16_000;

export const PI_CORE_TOOLS: ToolDefinition[] = [
  {
    name: "read",
    description: "Read a text file from the workspace with optional 1-indexed line range.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute file path." },
        startLine: { type: "number", description: "Optional 1-indexed start line." },
        endLine: { type: "number", description: "Optional 1-indexed end line (inclusive)." },
      },
      required: ["path"],
    },
  },
  {
    name: "write",
    description: "Create or overwrite a file with the provided content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute file path." },
        content: { type: "string", description: "Full content to write." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit",
    description: "Replace an exact substring in an existing file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative or absolute file path." },
        oldText: { type: "string", description: "Exact existing text to replace." },
        newText: { type: "string", description: "Replacement text." },
      },
      required: ["path", "oldText", "newText"],
    },
  },
  {
    name: "bash",
    description: "Run a shell command in the workspace directory.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        timeoutMs: { type: "number", description: "Optional timeout in ms (default 30000)." },
      },
      required: ["command"],
    },
  },
];

export const HARNESS_SCRIPT_TOOL: ToolDefinition = {
  name: "run_script",
  description: "Execute a helper script stored in the Harness² scripts component.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Script filename inside .hi2/harness/scripts." },
      args: { type: "string", description: "Optional command-line arguments." },
    },
    required: ["name"],
  },
};

export const HARNESS_SUBAGENT_TOOL: ToolDefinition = {
  name: "delegate_subagent",
  description: "Delegate a focused subtask to a specialized Harness² subagent.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Subagent name defined in .hi2/harness/subagents." },
      task: { type: "string", description: "Clear task description for the subagent." },
    },
    required: ["name", "task"],
  },
};

export function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, Math.floor(limit * 0.7));
  const tail = text.slice(-Math.floor(limit * 0.25));
  return `${head}\n\n... [truncated ${text.length - limit} chars] ...\n\n${tail}`;
}

export function resolveWorkspacePath(workspaceDir: string, targetPath: string): string {
  return path.isAbsolute(targetPath) ? path.normalize(targetPath) : path.resolve(workspaceDir, targetPath);
}

export interface CoreToolResult {
  output: string;
  isError: boolean;
}

export async function executeCoreTool(
  workspaceDir: string,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<CoreToolResult> {
  if (signal?.aborted) return { output: "Aborted", isError: true };
  try {
    switch (name) {
      case "read": {
        const filePath = resolveWorkspacePath(workspaceDir, String(args.path || ""));
        const raw = await fs.readFile(filePath, "utf8");
        const lines = raw.split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine) || 1);
        const end = Math.min(lines.length, Number(args.endLine) || lines.length);
        const numbered = lines
          .slice(start - 1, end)
          .map((line, i) => `${start + i}: ${line}`)
          .join("\n");
        return { output: truncateOutput(numbered), isError: false };
      }

      case "write": {
        const filePath = resolveWorkspacePath(workspaceDir, String(args.path || ""));
        const content = String(args.content ?? "");
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, content, "utf8");
        return {
          output: `Wrote ${content.length} bytes to ${path.relative(workspaceDir, filePath) || filePath}`,
          isError: false,
        };
      }

      case "edit": {
        const filePath = resolveWorkspacePath(workspaceDir, String(args.path || ""));
        const oldText = String(args.oldText ?? "");
        const newText = String(args.newText ?? "");
        if (!oldText) return { output: "Error: oldText must not be empty.", isError: true };
        const raw = await fs.readFile(filePath, "utf8");
        const idx = raw.indexOf(oldText);
        if (idx === -1) {
          return { output: `Error: oldText not found in ${filePath}.`, isError: true };
        }
        const secondIdx = raw.indexOf(oldText, idx + oldText.length);
        if (secondIdx !== -1) {
          return {
            output: `Error: oldText appears multiple times in ${filePath}. Provide more surrounding context.`,
            isError: true,
          };
        }
        const updated = raw.slice(0, idx) + newText + raw.slice(idx + oldText.length);
        await fs.writeFile(filePath, updated, "utf8");
        const oldLines = oldText.split(/\r?\n/).length;
        const newLines = newText.split(/\r?\n/).length;
        return {
          output: `Edited ${path.relative(workspaceDir, filePath) || filePath} (-${oldLines}/+${newLines} lines)`,
          isError: false,
        };
      }

      case "bash": {
        const command = String(args.command || "").trim();
        if (!command) return { output: "Error: command must not be empty.", isError: true };
        const timeoutMs = Math.min(120_000, Math.max(1000, Number(args.timeoutMs) || 30_000));
        const shell = process.env.SHELL || "/bin/sh";
        try {
          const { stdout, stderr } = await execFileAsync(shell, ["-c", command], {
            cwd: workspaceDir,
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            env: process.env,
            signal,
          });
          const combined = [stdout, stderr ? `[stderr]\n${stderr}` : ""].filter(Boolean).join("\n");
          return { output: truncateOutput(combined || "(no output)"), isError: false };
        } catch (err) {
          const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
          const combined = [
            `Exit code: ${e.code ?? "error"}`,
            e.stdout ? `[stdout]\n${e.stdout}` : "",
            e.stderr ? `[stderr]\n${e.stderr}` : "",
            !e.stdout && !e.stderr && e.message ? e.message : "",
          ]
            .filter(Boolean)
            .join("\n");
          return { output: truncateOutput(combined), isError: true };
        }
      }

      default:
        return { output: `Unknown tool: ${name}`, isError: true };
    }
  } catch (err) {
    return { output: `Tool ${name} failed: ${(err as Error).message}`, isError: true };
  }
}
