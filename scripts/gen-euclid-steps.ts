// Writes data/sources/euclid-steps/fibonacci-steps.csv: for consecutive Fibonacci numbers a = F(n+1),
// b = F(n), how many division steps Euclid's algorithm takes, against Lamé's bound (5 x the decimal
// digits of the smaller number). Every number in the table is computed here, none is typed in.
// Usage: npx tsx scripts/gen-euclid-steps.ts [--from 2] [--to 40]
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { paths } from "../src/shared/config.ts";

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};

/** F(1) = F(2) = 1. */
export function fibonacci(n: number): bigint {
  let a = 0n;
  let b = 1n;
  for (let i = 0; i < n; i++) [a, b] = [b, a + b];
  return a;
}

/** Number of divisions (a mod b) until the remainder is 0. */
export function euclidSteps(a: bigint, b: bigint): number {
  let steps = 0;
  while (b !== 0n) {
    [a, b] = [b, a % b];
    steps++;
  }
  return steps;
}

export function rows(from: number, to: number): string[][] {
  const out: string[][] = [];
  for (let n = from; n <= to; n++) {
    const a = fibonacci(n + 1);
    const b = fibonacci(n);
    const digits = b.toString().length;
    const steps = euclidSteps(a, b);
    const bound = 5 * digits;
    if (steps > bound) throw new Error(`Lamé's bound fails at n=${n}: this would be a bug`);
    out.push([String(n), a.toString(), b.toString(), String(steps), String(digits), String(bound)]);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const from = arg("from", 2);
  const to = arg("to", 40);
  const header = ["n", "a", "b", "euclid_steps", "digits_of_b", "lame_bound"];
  const csv = [header, ...rows(from, to)].map((r) => r.join(",")).join("\n") + "\n";
  const file = resolve(paths.sources, "euclid-steps", "fibonacci-steps.csv");
  writeFileSync(file, csv);
  console.log(`wrote ${file}: ${to - from + 1} rows (n = ${from}..${to}, a = F(n+1), b = F(n))`);
}
