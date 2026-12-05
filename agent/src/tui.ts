const enabled = !process.env.NO_COLOR;
const wrap = (code: string) => (value: string) => (enabled ? `\u001b[${code}m${value}\u001b[0m` : value);

export const dim = wrap("2");
export const bold = wrap("1");
export const green = wrap("32");
export const red = wrap("31");
export const yellow = wrap("33");
export const cyan = wrap("36");
export const magenta = wrap("35");

export function rule(label = ""): string {
  const width = 72;
  if (!label) return dim("─".repeat(width));
  const text = ` ${label} `;
  const left = Math.max(0, Math.floor((width - text.length) / 2));
  return dim("─".repeat(left)) + bold(text) + dim("─".repeat(Math.max(0, width - left - text.length)));
}

export function kv(key: string, value: string, tone: (value: string) => string = (entry) => entry): void {
  console.log(`${dim(key.padEnd(15))} ${tone(value)}`);
}

export function ok(label: string, detail = ""): void {
  console.log(`${green("✓")} ${bold(label)}${detail ? ` ${dim(detail)}` : ""}`);
}

export function bad(label: string, detail = ""): void {
  console.log(`${red("✗")} ${bold(label)}${detail ? ` ${dim(detail)}` : ""}`);
}

export function warn(label: string, detail = ""): void {
  console.log(`${yellow("!")} ${bold(label)}${detail ? ` ${dim(detail)}` : ""}`);
}

export function bullet(label: string, detail: string): void {
  console.log(`  ${cyan("·")} ${label} ${dim(detail)}`);
}
