const useColor = () => Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

function wrap(code: string, text: string): string {
  return useColor() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export const ansi = {
  bold: (s: string) => wrap("1", s),
  dim: (s: string) => wrap("2", s),
  cyan: (s: string) => wrap("36", s),
  green: (s: string) => wrap("32", s),
  yellow: (s: string) => wrap("33", s),
  red: (s: string) => wrap("31", s),
  magenta: (s: string) => wrap("35", s),
};

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
