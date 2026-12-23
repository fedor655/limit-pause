export type Reading = { time: number; asked: number; [window: string]: any }
export type Config = { on: boolean; lang: string; [window: string]: any }
export type Decision = { hold: boolean; until: number | null; reasons: { window: string; used: number; limit: number; resetsAt: number }[] }
export const WINDOWS: string[]
export function isFable(model: string | undefined): boolean
export function cleanConfig(raw: unknown): Config
export function cleanReading(raw: unknown): Reading | null
export function decide(config: Config, reading: Reading | null, now: number, model: string | undefined): Decision
export function mergeReading(old: Reading | null, fresh: Reading): Reading
export function parseSummary(text: string, now: number): Reading | null
export function mergeSummary(old: Reading | null, summary: Reading): Reading
export function explain(decision: Decision, now: number, lang: string): string
