export const TARGETS: Readonly<{ rpoSeconds: number; rtoSeconds: number }>;
export const FORMAT: string;
export type DrillOptions = {
  mode: 'logical' | 'pitr';
  owners: number;
  tasks: number;
  out: string | null;
  adminUrl: string | null;
  pgBin: string | null;
  port: number;
  archiveTimeout: number;
  tailSeconds: number;
  allowRemote: boolean;
};
export type DrillCheck = { name: string; pass: boolean; detail: string };
export type DrillScenario = { name: string; rtoSeconds: number; invariants: DrillCheck[]; passed: boolean };
export type DrillReport = {
  format: string;
  mode: 'logical' | 'pitr';
  server: string;
  scenarios: DrillScenario[];
  verdict: { rpo: string; rto: string };
  measured: Record<string, number>;
  passed: boolean;
};
export function parseArguments(argv: string[], env?: Record<string, string | undefined>): DrillOptions;
export function summarize(report: DrillReport): string;
