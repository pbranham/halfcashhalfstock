export function formatUsdFull(n: number): string;
export function formatNumberFull(n: number, formatter?: Intl.NumberFormat): string;
export function formatCompact(n: number, opts?: { currency?: boolean; digits?: number; forceCompact?: boolean }): string;
export function formatUsdCompact(n: number, digits?: number): string;
export function formatAxisTicks(values: number[], opts?: { currency?: boolean }): string[];
export function setFitNumber(node: HTMLElement, full: string, compact: string): HTMLElement;
export function fitNumbers(root?: ParentNode): void;
export function autoFitNumbers(root?: HTMLElement): void;
export function fitNumberHtml(full: string, compact: string): string;
