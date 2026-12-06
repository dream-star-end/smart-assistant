/**
 * Declarative bootstrap module contract for @openclaude/commercial.
 *
 * Modules register sequentially in explicit dependency order (DB / migrations ->
 * proxy / listeners -> sandbox / runtime -> channels / HTTP -> schedulers / ops)
 * and dispose in strict reverse registration order.
 */

export interface CommercialBootstrapModule<TCtx> {
  /** Stable unique name for ordering diagnostics and error reporting. */
  readonly name: string;
  /**
   * Initialize and attach this domain's artifacts onto the shared bootstrap context.
   * Synchronous or async; thrown errors propagate immediately unless rollback is enabled.
   */
  register(ctx: TCtx): Promise<void> | void;
  /**
   * Optional cleanup invoked in strict reverse registration order when disposing
   * registered modules.
   */
  dispose?(ctx: TCtx): Promise<void> | void;
}

export interface BootstrapDisposeError {
  readonly module: string;
  readonly error: unknown;
}

export interface StartAllOptions {
  /**
   * When true, any registration failure automatically disposes already-registered
   * modules in reverse order before rethrowing the original error.
   * Defaults to false so callers preserve existing fail-fast boot semantics.
   */
  readonly rollbackOnError?: boolean;
  /** Optional observer invoked for each error raised during rollback disposal. */
  readonly onDisposeError?: (err: BootstrapDisposeError) => void;
}

export class CommercialBootstrapRegistry<TCtx> {
  private readonly modules: CommercialBootstrapModule<TCtx>[] = [];
  private readonly registered: CommercialBootstrapModule<TCtx>[] = [];
  private readonly moduleNames = new Set<string>();
  private started = false;

  add(mod: CommercialBootstrapModule<TCtx>): this {
    if (this.started) {
      throw new Error(
        `[commercial] cannot add bootstrap module "${mod.name}" after startAll() has started`,
      );
    }
    const name = mod.name.trim();
    if (!name) {
      throw new Error("[commercial] bootstrap module name must be non-empty");
    }
    if (this.moduleNames.has(name)) {
      throw new Error(`[commercial] duplicate bootstrap module name: "${name}"`);
    }
    this.moduleNames.add(name);
    this.modules.push(mod);
    return this;
  }

  addAll(mods: readonly CommercialBootstrapModule<TCtx>[]): this {
    for (const mod of mods) {
      this.add(mod);
    }
    return this;
  }

  names(): readonly string[] {
    return this.modules.map((m) => m.name);
  }

  registeredNames(): readonly string[] {
    return this.registered.map((m) => m.name);
  }

  async startAll(ctx: TCtx, options: StartAllOptions = {}): Promise<void> {
    if (this.started) {
      throw new Error("[commercial] bootstrap registry startAll() already called");
    }
    this.started = true;

    for (const mod of this.modules) {
      try {
        await mod.register(ctx);
        this.registered.push(mod);
      } catch (err) {
        if (options.rollbackOnError) {
          await this.disposeAll(ctx, options.onDisposeError);
        }
        throw err;
      }
    }
  }

  async disposeAll(
    ctx: TCtx,
    onError?: (err: BootstrapDisposeError) => void,
  ): Promise<BootstrapDisposeError[]> {
    const errors: BootstrapDisposeError[] = [];
    const toDispose = this.registered.splice(0, this.registered.length).reverse();
    for (const mod of toDispose) {
      if (!mod.dispose) continue;
      try {
        await mod.dispose(ctx);
      } catch (error) {
        const entry: BootstrapDisposeError = { module: mod.name, error };
        errors.push(entry);
        onError?.(entry);
      }
    }
    return errors;
  }
}
