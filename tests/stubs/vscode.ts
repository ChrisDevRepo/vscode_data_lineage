export class CancellationTokenSource {
  private cancelled = false;
  private readonly listeners = new Set<() => void>();
  public readonly token: {
    readonly isCancellationRequested: boolean;
    onCancellationRequested(listener: () => void): { dispose(): void };
  };
  constructor() {
    const source = this;
    this.token = {
      get isCancellationRequested() { return source.cancelled; },
      onCancellationRequested(listener) {
        source.listeners.add(listener);
        return { dispose: () => source.listeners.delete(listener) };
      },
    };
  }
  public cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const listener of this.listeners) listener();
  }
  public dispose(): void {}
}

/** `vscode.extensions`: the installed-extension list (`all`) a test defines before reading it. */
export const extensions: { all?: readonly unknown[] } = {};

/**
 * The language-model classes `vscodeLmTransport` constructs and reads; values match the VS Code
 * API.
 */
export enum LanguageModelChatMessageRole {
  User = 1,
  Assistant = 2,
}

export class LanguageModelTextPart {
  constructor(public readonly value: string) {}
}

export class LanguageModelToolCallPart {
  constructor(
    public readonly callId: string,
    public readonly name: string,
    public readonly input: object,
  ) {}
}

export class LanguageModelToolResultPart {
  constructor(
    public readonly callId: string,
    public readonly content: readonly unknown[],
  ) {}
}

export class LanguageModelChatMessage {
  constructor(
    public readonly role: LanguageModelChatMessageRole,
    public readonly content: readonly unknown[],
    public readonly name?: string,
  ) {}

  public static User(content: string | readonly unknown[], name?: string): LanguageModelChatMessage {
    return new LanguageModelChatMessage(LanguageModelChatMessageRole.User, typeof content === 'string' ? [new LanguageModelTextPart(content)] : content, name);
  }

  public static Assistant(content: string | readonly unknown[], name?: string): LanguageModelChatMessage {
    return new LanguageModelChatMessage(LanguageModelChatMessageRole.Assistant, typeof content === 'string' ? [new LanguageModelTextPart(content)] : content, name);
  }
}

export class LanguageModelError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
  }

  public static NoPermissions(message?: string): LanguageModelError { return new LanguageModelError(message ?? '', 'NoPermissions'); }
  public static Blocked(message?: string): LanguageModelError { return new LanguageModelError(message ?? '', 'Blocked'); }
  public static NotFound(message?: string): LanguageModelError { return new LanguageModelError(message ?? '', 'NotFound'); }
}

/**
 * `vscode.lm`: the models a test registers in `models`, filtered by the selector as the host does.
 */
export const lm = {
  models: [] as Array<Record<string, unknown>>,
  changeListeners: new Set<() => void>(),
  selectChatModels(selector: Record<string, unknown> = {}): Promise<Array<Record<string, unknown>>> {
    return Promise.resolve(lm.models.filter((model) => Object.entries(selector).every(([key, value]) => value === undefined || model[key] === value)));
  },
  onDidChangeChatModels(listener: () => void) {
    lm.changeListeners.add(listener);
    return { dispose: () => { lm.changeListeners.delete(listener); } };
  },
  reset() {
    lm.models = [];
    lm.changeListeners.clear();
  },
};
