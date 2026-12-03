export interface OpencodeToastBody {
  readonly title?: string;
  readonly message: string;
  readonly variant: "info" | "success" | "warning" | "error";
  readonly duration?: number;
}

export interface OpencodeSdkResult<T = unknown> {
  readonly data?: T;
  readonly error?: unknown;
  readonly response?: { readonly status?: number };
}

export interface OpencodeGenerateTextInput {
  readonly model: { readonly providerID: string; readonly id: string };
  readonly prompt: string;
  readonly maxOutputTokens?: number;
}

/**
 * Structural subset of @opencode-ai/sdk OpencodeClient (v1) AND OpenCode v2
 * plugin context (`ctx.generate.text` + `ctx.ui.toast`).
 * Keeps @frontier-updater/opencode free of hard runtime SDK version pinning.
 */
export interface OpencodeDialogConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly label?: {
    readonly confirm?: string;
    readonly cancel?: string;
  };
}

export interface OpencodeDialogAlertOptions {
  readonly title: string;
  readonly message: string;
}

export interface OpencodeClientLike {
  readonly generate?: {
    text(input: OpencodeGenerateTextInput): Promise<{ readonly text?: string } | unknown>;
  };
  readonly session?: {
    create(options?: {
      readonly body?: { readonly parentID?: string; readonly title?: string };
      readonly query?: { readonly directory?: string };
    }): Promise<OpencodeSdkResult<{ readonly id?: string }>>;
    prompt(options: {
      readonly path: { readonly id: string };
      readonly body: {
        readonly model?: { readonly providerID: string; readonly modelID: string };
        readonly system?: string;
        readonly tools?: Readonly<Record<string, boolean>>;
        readonly parts: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
      };
      readonly query?: { readonly directory?: string };
    }): Promise<OpencodeSdkResult<unknown>>;
    delete(options: {
      readonly path: { readonly id: string };
      readonly query?: { readonly directory?: string };
    }): Promise<OpencodeSdkResult<unknown>>;
  };
  readonly tui?: {
    showToast(options?: {
      readonly body?: OpencodeToastBody;
      readonly query?: { readonly directory?: string };
    }): Promise<OpencodeSdkResult<unknown>>;
  };
  readonly ui?: {
    readonly toast?:
      | ((input: OpencodeToastBody) => unknown)
      | { readonly show: (input: OpencodeToastBody) => unknown };
    readonly dialog?: {
      readonly confirm?: (
        options: OpencodeDialogConfirmOptions,
      ) => Promise<boolean | undefined>;
      readonly alert?: (options: OpencodeDialogAlertOptions) => Promise<void>;
    };
  };
}

export interface OpencodeV2SetupContext {
  readonly location?: { readonly directory?: string };
  readonly generate?: OpencodeClientLike["generate"];
  readonly client?: OpencodeClientLike;
  readonly ui?: OpencodeClientLike["ui"];
}

export interface OpencodePluginInput {
  readonly client: OpencodeClientLike;
  readonly directory?: string;
  readonly worktree?: string;
}

export interface OpencodePluginHooks {
  readonly event?: (input: { readonly event: { readonly type?: string } }) => Promise<void>;
}

export interface OpencodeModelEntry {
  name?: string;
  [key: string]: unknown;
}

export interface OpencodeProviderEntry {
  models?: Record<string, OpencodeModelEntry>;
  [key: string]: unknown;
}

export interface OpencodeConfigFile {
  model?: string;
  small_model?: string;
  provider?: Record<string, OpencodeProviderEntry>;
  [key: string]: unknown;
}
