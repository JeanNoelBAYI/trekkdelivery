/**
 * Generic, table-driven state machine. The API never sets a status directly:
 * it asks the machine for the next state given (current state, event, actor),
 * and persists the result + a history row in the same transaction.
 */

export type ActorType = 'customer' | 'merchant' | 'courier' | 'ops' | 'finance' | 'system' | 'psp';

export interface TransitionDef<S extends string, E extends string> {
  readonly event: E;
  readonly from: readonly S[];
  readonly to: S;
  readonly actors: readonly ActorType[];
}

export class InvalidTransitionError extends Error {
  readonly code: string;
  constructor(
    readonly machine: string,
    readonly from: string,
    readonly event: string,
  ) {
    super(`${machine}: event "${event}" is not allowed from state "${from}"`);
    this.name = 'InvalidTransitionError';
    this.code = `${machine.toUpperCase()}_INVALID_TRANSITION`;
  }
}

export class ActorNotAllowedError extends Error {
  readonly code: string;
  constructor(
    readonly machine: string,
    readonly event: string,
    readonly actor: ActorType,
  ) {
    super(`${machine}: actor "${actor}" may not trigger "${event}"`);
    this.name = 'ActorNotAllowedError';
    this.code = `${machine.toUpperCase()}_ACTOR_NOT_ALLOWED`;
  }
}

export class StateMachine<S extends string, E extends string> {
  private readonly byEvent = new Map<E, TransitionDef<S, E>[]>();

  constructor(
    readonly name: string,
    readonly states: readonly S[],
    readonly transitions: readonly TransitionDef<S, E>[],
  ) {
    const known = new Set<string>(states);
    for (const t of transitions) {
      for (const s of [...t.from, t.to]) {
        if (!known.has(s)) throw new Error(`${name}: transition "${t.event}" references unknown state "${s}"`);
      }
      const list = this.byEvent.get(t.event) ?? [];
      // Guarantee determinism: one event may not lead to two targets from the same source.
      for (const other of list) {
        const overlap = other.from.filter((s) => t.from.includes(s));
        if (overlap.length) throw new Error(`${name}: event "${t.event}" is ambiguous from ${overlap.join(', ')}`);
      }
      list.push(t);
      this.byEvent.set(t.event, list);
    }
  }

  private find(from: S, event: E): TransitionDef<S, E> | undefined {
    return this.byEvent.get(event)?.find((t) => t.from.includes(from));
  }

  /** Returns the next state or throws InvalidTransitionError / ActorNotAllowedError. */
  next(from: S, event: E, actor: ActorType): S {
    const t = this.find(from, event);
    if (!t) throw new InvalidTransitionError(this.name, from, event);
    if (!t.actors.includes(actor)) throw new ActorNotAllowedError(this.name, event, actor);
    return t.to;
  }

  can(from: S, event: E, actor: ActorType): boolean {
    const t = this.find(from, event);
    return !!t && t.actors.includes(actor);
  }

  /** Events this actor may trigger now. Used to render only valid action buttons. */
  availableEvents(from: S, actor: ActorType): E[] {
    return this.transitions.filter((t) => t.from.includes(from) && t.actors.includes(actor)).map((t) => t.event);
  }

  isTerminal(state: S): boolean {
    return !this.transitions.some((t) => t.from.includes(state));
  }
}
