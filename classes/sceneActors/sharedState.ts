/**
 * State that everyone with a shared app has the same of: Stageforge's `sharedState`
 * (`submodules/stageforge/src/lib/SharedState.ts`), which explains it, plus React.
 *
 * ```tsx
 * const shared = sharedState({ on: false });
 * function Lamp() {
 *   const { on } = shared.use();
 *   return <mesh {...pressable(() => shared.set({ on: !on }))}>…</mesh>;
 * }
 * runObjectActor({ name: "lamp", size, View: Lamp, shared });
 * ```
 */
import { useSyncExternalStore } from "react";
import {
  type Json,
  type SharedPerson,
  SharedState,
  type SharedStateOptions,
} from "../../submodules/stageforge/mod.ts";

// deno-lint-ignore ban-types
export class AppState<S extends Record<string, Json>, A = {}, E = {}> extends SharedState<S, A, E> {
  private readonly follow = (changed: () => void) => this.subscribe(changed);
  private readonly readState = () => this.get();
  private readonly readPeople = () => this.people;

  /** The state, in a component: drawn again when it changes. */
  use(): Readonly<S> {
    return useSyncExternalStore(this.follow, this.readState, this.readState);
  }
  /** Who holds a field, or null, in a component: "Ann is moving this". */
  useHolder(key: keyof S & string): SharedPerson | null {
    return useSyncExternalStore(this.follow, () => this.holder(key), () => this.holder(key));
  }
  /** Who has the app open, its owner first. */
  usePeople(): readonly SharedPerson[] {
    return useSyncExternalStore(this.follow, this.readPeople, this.readPeople);
  }
}

// deno-lint-ignore ban-types
export function sharedState<S extends Record<string, Json>, A = {}, E = {}>(
  initial: S,
  options?: SharedStateOptions<S, A, E>,
): AppState<S, A, E> {
  return new AppState(initial, options);
}
