/**
 * @fileoverview Single registry mapping provider names to inner-harness adapters.
 * Adding a new inner harness requires registering one adapter here with zero core engine changes.
 */

import { InputError } from '../core/types.ts';
import type { ProviderAdapter, ProviderCapabilities, ProviderKind } from '../core/types.ts';
import { agyAdapter } from './agy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';

const ADAPTER_MAP: ReadonlyMap<ProviderKind, ProviderAdapter> = new Map<ProviderKind, ProviderAdapter>([
  ['claude', claudeAdapter],
  ['codex', codexAdapter],
  ['agy', agyAdapter],
]);

/** Checks whether an arbitrary value is a registered provider kind. */
export function isProviderKind(value: unknown): value is ProviderKind {
  return typeof value === 'string' && ADAPTER_MAP.has(value as ProviderKind);
}

/** Returns the registered ProviderAdapter for a provider kind. */
export function getAdapter(kind: ProviderKind): ProviderAdapter {
  const adapter = ADAPTER_MAP.get(kind);
  if (adapter === undefined) {
    throw new InputError(`unregistered provider adapter: ${String(kind)}`);
  }
  return adapter;
}

/** Summary of a registered adapter for CLI inspection. */
export interface AdapterDescriptor {
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;
}

/** Lists all registered inner-harness adapters and their declared capabilities. */
export function listAdapters(): readonly AdapterDescriptor[] {
  const result: AdapterDescriptor[] = [];
  for (const adapter of ADAPTER_MAP.values()) {
    result.push({ kind: adapter.kind, capabilities: adapter.capabilities });
  }
  return result;
}
