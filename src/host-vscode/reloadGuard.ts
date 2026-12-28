/**
 * Stops a render error that recurs after a reload from looping. A reload replaces the webview, so
 * the page cannot remember it reloaded; the host does. It allows one replace, then refuses until a
 * graph renders.
 */
export interface ReloadGuard {
  /** Runs `replace` unless a replace is still waiting for a healthy render. */
  reload(replace: () => void): void;
  /** Whether `reload` would run its replace now. */
  available(): boolean;
  /** A graph rendered: the replaced webview is healthy, so the next error may reload again. */
  healthy(): void;
}

/** Outlives every panel: the replace disposes the panel that requested it. */
export function createReloadGuard(): ReloadGuard {
  let awaitingRender = false;
  return {
    reload(replace) {
      if (awaitingRender) return;
      awaitingRender = true;
      replace();
    },
    available: () => !awaitingRender,
    healthy() { awaitingRender = false; },
  };
}

/**
 * Resets the guard on the `render-state` message, the webview's report after a graph renders (a
 * graph in render-limit mode sends none). Other handlers pass through.
 */
export function withReloadGuard<H extends { 'render-state': (msg: never) => unknown }>(handlers: H, guard: ReloadGuard): H {
  return {
    ...handlers,
    'render-state': (msg: never) => {
      guard.healthy();
      return handlers['render-state'](msg);
    },
  };
}
