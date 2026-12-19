export interface Config {
  port: number;
  host: string;
  /** Read from env only; never logged or returned. Phase 1 uses it to mint xAI ephemeral tokens. */
  xaiApiKey: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? "0.0.0.0",
    xaiApiKey: env.XAI_API_KEY || undefined,
  };
}
